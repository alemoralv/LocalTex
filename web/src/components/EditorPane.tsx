// Center pane: CodeMirror 6 editor with LaTeX highlighting
// (codemirror-lang-latex), debounced autosave, and cursor tracking. Cursor
// position is lifted to App.tsx via `onCursorChange` (M4) so the Toolbar's
// "Locate in PDF" button / Ctrl+Alt+J shortcut can read the live
// {file, line, col} for forward SyncTeX without this component needing to
// know anything about synctex itself.

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import CodeMirror, { EditorView, type Statistics } from '@uiw/react-codemirror';
import { EditorSelection, type Extension } from '@codemirror/state';
import { linter, lintGutter, setDiagnostics, type Diagnostic as CmDiagnostic } from '@codemirror/lint';
import { latex } from 'codemirror-lang-latex';
import { fetchFile, saveFile, type Diagnostic } from '../lib/api';
import { useTheme } from '../theme/ThemeProvider';
import { PRESET_IS_DARK } from '../theme/presets';
import type { TokenMap } from '../theme/tokens';

/** Requested jump target for the "click a log row -> scroll editor to
 * line" flow (LogPanel -> App -> here). `nonce` changes on every click so
 * repeated clicks on the same line still re-trigger the scroll/select even
 * though `line` didn't change. */
export interface JumpTarget {
  line: number;
  nonce: number;
}

interface EditorPaneProps {
  project: string | null;
  filePath: string | null;
  /** Diagnostics from the most recent compile (all files); this component
   * filters to the ones whose `file` matches `filePath` and renders them as
   * CM6 lint underlines + gutter markers. */
  diagnostics: Diagnostic[];
  jumpToLine: JumpTarget | null;
  /** Fires whenever the cursor's line/col changes (same data already shown
   * in the "Ln N, Col N" header) — lifted to App.tsx for forward SyncTeX
   * (M4), which needs the live cursor position outside this component. */
  onCursorChange?: (pos: { line: number; col: number }) => void;
}

interface CursorPos {
  line: number;
  col: number;
}

type SaveState = 'idle' | 'dirty' | 'saving' | 'saved' | 'error';

const AUTOSAVE_DELAY_MS = 800;

// Editor theme (chrome only: background/text/caret/selection/gutters) built
// from the *active* design tokens (M5) instead of hardcoded hex. Passed as
// CodeMirror's `theme` prop; @uiw/react-codemirror's own useCodeMirror hook
// already dispatches a `StateEffect.reconfigure` whenever the `theme` prop
// object changes reference (see its source, useCodeMirror.ts) — this
// reconfigures the view's extensions in place without recreating the
// EditorState, so doc content/selection/undo history all survive a theme
// switch. That's the same "don't lose editor state" guarantee a manually
// wired Compartment would give; using the library's existing prop-diffing
// avoids introducing a second, redundant reconfiguration mechanism (see
// NOTES-M5.md for the full reasoning). `buildEditorTheme` itself stays a
// pure function so it's trivially memoizable by the caller.
//
// Note: codemirror-lang-latex ships no theme/dark-mode-aware highlight
// styles of its own (confirmed by inspecting its dist bundle) — LaTeX
// syntax coloring comes from @uiw/codemirror-extensions-basic-setup's
// default highlight style, which is unaffected by this theme extension.
// This function only ever touches editor chrome, matching plan section 10's
// token list for the editor (editor-bg, editor-text, gutter, selection,
// accent for cursor/active-line accents) — it is not a general theme
// system for syntax colors.
function buildEditorTheme(tokens: TokenMap, dark: boolean): Extension {
  return EditorView.theme(
    {
      '&': {
        backgroundColor: tokens['editor-bg'],
        color: tokens['editor-text'],
        height: '100%',
        fontSize: '13px',
      },
      '.cm-content': {
        caretColor: tokens.accent,
        fontFamily: "'Cascadia Code', 'Consolas', monospace",
        padding: '8px 0',
      },
      '.cm-cursor, .cm-dropCursor': { borderLeftColor: tokens.accent },
      '&.cm-focused .cm-selectionBackground, .cm-selectionBackground, .cm-content ::selection': {
        backgroundColor: tokens.selection,
      },
      '.cm-gutters': {
        backgroundColor: tokens.surface,
        color: tokens.gutter,
        border: 'none',
      },
      '.cm-activeLine': { backgroundColor: dark ? 'rgba(255,255,255,0.03)' : 'rgba(0,0,0,0.03)' },
      '.cm-activeLineGutter': { backgroundColor: dark ? 'rgba(255,255,255,0.05)' : 'rgba(0,0,0,0.05)' },
      '&.cm-editor.cm-focused': { outline: 'none' },
    },
    { dark },
  );
}

const latexExtension = latex({
  enableAutocomplete: true,
  enableLinting: true,
  enableTooltips: true,
  autoCloseTags: true,
  autoCloseBrackets: true,
});

// `linter(() => [])` is a no-op diagnostic *source* — it never actually
// runs — but including it wires up @codemirror/lint's shared state field so
// that the imperative `setDiagnostics(state, ...)` dispatch below (driven
// by compile results, not document edits) has something to update.
// `lintGutter()` adds the gutter dots; the squiggly underlines come from
// the same lint state automatically.
const extensions = [latexExtension, linter(() => []), lintGutter()];

export function EditorPane({ project, filePath, diagnostics, jumpToLine, onCursorChange }: EditorPaneProps) {
  const { tokens, resolvedPreset } = useTheme();
  const editorTheme = useMemo(
    () => buildEditorTheme(tokens, PRESET_IS_DARK[resolvedPreset]),
    [tokens, resolvedPreset],
  );

  const [content, setContent] = useState('');
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [saveState, setSaveState] = useState<SaveState>('idle');
  const [cursor, setCursor] = useState<CursorPos>({ line: 1, col: 1 });

  const contentRef = useRef(content);
  contentRef.current = content;

  const viewRef = useRef<EditorView | null>(null);
  const handleCreateEditor = useCallback((view: EditorView) => {
    viewRef.current = view;
  }, []);

  const saveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  // (project, filePath) the pending/last-scheduled save targets — kept in a
  // ref so the debounce callback and the flush-on-switch logic always save
  // to the file that was actually edited, not whatever is active by the
  // time the timer fires.
  const saveTarget = useRef<{ project: string; filePath: string } | null>(null);

  // Load file content whenever the active file changes; flush any pending
  // autosave for the *previous* file first so a quick file switch never
  // silently drops an edit.
  useEffect(() => {
    if (saveTimer.current) {
      clearTimeout(saveTimer.current);
      saveTimer.current = null;
      const pending = saveTarget.current;
      if (pending) {
        saveFile(pending.project, pending.filePath, contentRef.current).catch(() => {
          // Best-effort flush; nothing actionable to do if this fails.
        });
      }
    }
    saveTarget.current = null;
    setSaveState('idle');
    setLoadError(null);

    if (!project || !filePath) {
      setContent('');
      return;
    }

    let cancelled = false;
    setLoading(true);
    fetchFile(project, filePath)
      .then(({ content: text }) => {
        if (cancelled) return;
        setContent(text);
      })
      .catch((err) => {
        if (cancelled) return;
        setLoadError(String(err));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });

    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [project, filePath]);

  const scheduleSave = useCallback(
    (nextContent: string) => {
      if (!project || !filePath) return;
      saveTarget.current = { project, filePath };
      setSaveState('dirty');
      if (saveTimer.current) clearTimeout(saveTimer.current);
      saveTimer.current = setTimeout(() => {
        const target = saveTarget.current;
        saveTimer.current = null;
        if (!target) return;
        setSaveState('saving');
        saveFile(target.project, target.filePath, nextContent)
          .then(() => setSaveState('saved'))
          .catch(() => setSaveState('error'));
      }, AUTOSAVE_DELAY_MS);
    },
    [project, filePath],
  );

  const handleChange = useCallback(
    (value: string) => {
      setContent(value);
      scheduleSave(value);
    },
    [scheduleSave],
  );

  const handleStatistics = useCallback(
    (stats: Statistics) => {
      const pos = {
        line: stats.line.number,
        col: stats.selectionAsSingle.head - stats.line.from + 1,
      };
      setCursor(pos);
      onCursorChange?.(pos);
    },
    [onCursorChange],
  );

  // Push the latest compile diagnostics into CM6's lint state whenever they
  // change or the open file changes. Only diagnostics whose `file` matches
  // the file actually open here are shown (App passes the full, unfiltered
  // list from the last compile). Diagnostics without a line number can't be
  // placed on a specific line and are skipped (still visible in LogPanel).
  useEffect(() => {
    const view = viewRef.current;
    if (!view || loading) return;
    const relevant = filePath ? diagnostics.filter((d) => d.file === filePath && d.line != null) : [];
    const docLines = view.state.doc.lines;
    const cmDiagnostics: CmDiagnostic[] = relevant.map((d) => {
      const lineNo = Math.min(Math.max(1, d.line as number), docLines);
      const line = view.state.doc.line(lineNo);
      return {
        from: line.from,
        to: line.to,
        severity: d.level === 'error' ? 'error' : 'warning',
        message: d.message,
      };
    });
    view.dispatch(setDiagnostics(view.state, cmDiagnostics));
  }, [diagnostics, filePath, loading, content]);

  // "Jump to line" requests from LogPanel (via App): move the cursor to the
  // requested line and scroll it into view. `content`/`loading` are in the
  // deps so a jump that arrives together with a file switch waits for the
  // new document to actually be loaded before it runs.
  useEffect(() => {
    const view = viewRef.current;
    if (!view || !jumpToLine || loading) return;
    const lineNo = Math.min(Math.max(1, jumpToLine.line), view.state.doc.lines);
    const line = view.state.doc.line(lineNo);
    view.dispatch({
      selection: EditorSelection.cursor(line.from),
      effects: EditorView.scrollIntoView(line.from, { y: 'center' }),
    });
    view.focus();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [jumpToLine, loading, content]);

  const statusLabel = useMemo(() => {
    switch (saveState) {
      case 'dirty':
        return 'Unsaved changes…';
      case 'saving':
        return 'Saving…';
      case 'saved':
        return 'Saved';
      case 'error':
        return 'Save failed';
      default:
        return '';
    }
  }, [saveState]);

  if (!project || !filePath) {
    return (
      <div className="lt-pane lt-editor">
        <div className="lt-pane__header">Editor</div>
        <div className="lt-pane__placeholder">No file open. Select a file from the tree.</div>
      </div>
    );
  }

  return (
    <div className="lt-pane lt-editor">
      <div className="lt-pane__header lt-editor__header">
        <span className="lt-editor__filename">{filePath}</span>
        <span className={`lt-editor__status lt-editor__status--${saveState}`}>{statusLabel}</span>
        <span className="lt-editor__cursor">
          Ln {cursor.line}, Col {cursor.col}
        </span>
      </div>
      {loadError ? <div className="lt-pane__placeholder">{loadError}</div> : null}
      <div className="lt-editor__body">
        {loading ? (
          <div className="lt-pane__placeholder">Loading…</div>
        ) : (
          <CodeMirror
            value={content}
            height="100%"
            theme={editorTheme}
            extensions={extensions}
            onChange={handleChange}
            onStatistics={handleStatistics}
            onCreateEditor={handleCreateEditor}
          />
        )}
      </div>
    </div>
  );
}
