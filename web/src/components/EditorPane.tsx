// Center pane: CodeMirror 6 editor with LaTeX highlighting
// (codemirror-lang-latex), debounced autosave with resilience, and cursor
// tracking. Cursor position is lifted to App.tsx via `onCursorChange` (M4)
// so the Toolbar's "Locate in PDF" button / Ctrl+Alt+J shortcut can read the
// live {file, line, col} for forward SyncTeX without this component needing
// to know anything about synctex itself.
//
// Post-v1 fix (autosave resilience + manual save): the original autosave
// made exactly one attempt per debounce and, on failure, sat in an 'error'
// state with no retry, no error detail anywhere, and no way to force a save
// short of typing another character. Root cause of the user-reported bug: a
// save that rejected client-side (never reached the server) left stale
// content on disk, and a subsequent compile built from that stale disk
// content with no warning. This file now retries failed autosaves (2x,
// 500ms/1500ms backoff), logs+surfaces the failure reason, adds a Ctrl+S /
// header "Save" manual trigger, and exposes an imperative `flushPendingSave`
// (via forwardRef/useImperativeHandle) that App.tsx awaits before every
// compile POST -- see App.tsx's handleCompile.

import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
} from 'react';
import CodeMirror, { EditorView, type Statistics } from '@uiw/react-codemirror';
import { EditorSelection, Prec, type Extension } from '@codemirror/state';
import { keymap } from '@codemirror/view';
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
  /** Fires once an autosave has exhausted its retries and given up (post-v1
   * fix). App.tsx wires this to the existing toast mechanism so a save
   * failure is visible even if the user isn't looking at the editor header's
   * status text. */
  onSaveError?: (filePath: string, reason: string) => void;
}

interface CursorPos {
  line: number;
  col: number;
}

type SaveState = 'idle' | 'dirty' | 'saving' | 'saved' | 'error';

/** Imperative handle exposed to App.tsx (post-v1 fix, FIX 2's
 * compile-flushes-first guarantee). If a save is pending/dirty/in-error,
 * awaits ONE fresh `saveFile` attempt for the editor's CURRENT content
 * (deliberately not the retrying autosave chain — a compile-time flush
 * should fail fast, not sit through up to ~2s of backoff) and resolves
 * `{ok:false, error}` on failure so the caller can abort the compile rather
 * than build from stale disk content. Resolves `{ok:true}` immediately for
 * the trivial "nothing dirty" case. */
export interface EditorPaneHandle {
  flushPendingSave: () => Promise<{ ok: boolean; error?: string }>;
}

const AUTOSAVE_DELAY_MS = 800;
/** Backoff (ms) before each of the 2 automatic retries following a failed
 * background autosave. Does not apply to the single-shot `flushPendingSave`
 * attempt (see above). */
const AUTOSAVE_RETRY_BACKOFFS_MS = [500, 1500];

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
// EditorView.lineWrapping soft-wraps long lines at the pane edge; wrapped
// continuation rows share the logical line's number (no horizontal scroll).
const extensions = [latexExtension, linter(() => []), lintGutter(), EditorView.lineWrapping];

/** `performSave`'s low-level result shape — used by both the retrying
 * background autosave path and the single-shot flush path so error
 * formatting/logging stays in one place. */
interface SaveAttemptResult {
  ok: boolean;
  error?: string;
}

async function performSave(project: string, filePath: string, content: string): Promise<SaveAttemptResult> {
  try {
    await saveFile(project, filePath, content);
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export const EditorPane = forwardRef<EditorPaneHandle, EditorPaneProps>(function EditorPane(
  { project, filePath, diagnostics, jumpToLine, onCursorChange, onSaveError },
  ref,
) {
  const { tokens, resolvedPreset } = useTheme();
  const editorTheme = useMemo(
    () => buildEditorTheme(tokens, PRESET_IS_DARK[resolvedPreset]),
    [tokens, resolvedPreset],
  );

  const [content, setContent] = useState('');
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [saveState, setSaveState] = useState<SaveState>('idle');
  const [saveError, setSaveError] = useState<string | null>(null);
  const [cursor, setCursor] = useState<CursorPos>({ line: 1, col: 1 });

  const contentRef = useRef(content);
  contentRef.current = content;
  const projectRef = useRef(project);
  projectRef.current = project;
  const filePathRef = useRef(filePath);
  filePathRef.current = filePath;
  const saveStateRef = useRef(saveState);
  saveStateRef.current = saveState;

  const viewRef = useRef<EditorView | null>(null);
  const handleCreateEditor = useCallback((view: EditorView) => {
    viewRef.current = view;
  }, []);

  const saveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Backoff timer for a pending automatic retry (distinct from `saveTimer`,
  // which is the 800ms debounce before the *first* attempt of a given edit).
  const retryTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Bumped on every new save attempt "session" (a scheduled autosave firing,
  // a manual trigger, or a flush). Any in-flight retry loop checks this
  // before touching state after an `await`, so a newer attempt always wins
  // and a superseded one never clobbers fresher state (e.g. flushPendingSave
  // superseding an autosave retry that's mid-backoff).
  const saveSeq = useRef(0);
  // (project, filePath) the pending/last-scheduled save targets — kept in a
  // ref so the debounce callback and the flush-on-switch logic always save
  // to the file that was actually edited, not whatever is active by the
  // time the timer fires.
  const saveTarget = useRef<{ project: string; filePath: string } | null>(null);

  /** Background autosave with resilience: on failure, retries automatically
   * (2x, 500ms/1500ms backoff) before settling into 'error'. Every failure
   * (including ones that get retried) is logged via console.error so it's
   * diagnosable even if the user never notices the status text; the final
   * give-up also calls `onSaveError` (App.tsx's toast). */
  const runAutosaveWithRetry = useCallback(
    async (target: { project: string; filePath: string }, text: string) => {
      const seq = ++saveSeq.current;
      setSaveState('saving');
      for (let attempt = 0; ; attempt += 1) {
        const result = await performSave(target.project, target.filePath, text);
        if (saveSeq.current !== seq) return; // superseded by a newer attempt/flush
        if (result.ok) {
          setSaveState('saved');
          setSaveError(null);
          saveTarget.current = null;
          return;
        }
        const reason = result.error ?? 'Unknown error';
        // eslint-disable-next-line no-console
        console.error(
          `[EditorPane] autosave failed for ${target.filePath} (attempt ${attempt + 1}):`,
          result.error,
        );
        if (attempt >= AUTOSAVE_RETRY_BACKOFFS_MS.length) {
          setSaveState('error');
          setSaveError(reason);
          onSaveError?.(target.filePath, reason);
          return;
        }
        setSaveError(reason);
        await new Promise<void>((resolve) => {
          retryTimer.current = setTimeout(() => {
            retryTimer.current = null;
            resolve();
          }, AUTOSAVE_RETRY_BACKOFFS_MS[attempt]);
        });
        if (saveSeq.current !== seq) return; // superseded while waiting on backoff
      }
    },
    [onSaveError],
  );

  /** Forces an immediate save attempt for the current content, bypassing
   * the 800ms debounce (still goes through the retry-with-backoff path, same
   * as a normal autosave) — the header "Save" button and Ctrl+S both call
   * this. */
  const triggerManualSave = useCallback(() => {
    const proj = projectRef.current;
    const path = filePathRef.current;
    if (!proj || !path) return;
    if (saveTimer.current) {
      clearTimeout(saveTimer.current);
      saveTimer.current = null;
    }
    if (retryTimer.current) {
      clearTimeout(retryTimer.current);
      retryTimer.current = null;
    }
    saveTarget.current = { project: proj, filePath: path };
    void runAutosaveWithRetry({ project: proj, filePath: path }, contentRef.current);
  }, [runAutosaveWithRetry]);
  const triggerManualSaveRef = useRef(triggerManualSave);
  triggerManualSaveRef.current = triggerManualSave;

  /** Imperative flush for App.tsx's flush-before-compile guarantee (FIX 2).
   * A single fresh attempt (not the retry chain) so a compile click fails
   * fast rather than waiting out ~2s of autosave backoff. */
  const flushPendingSave = useCallback(async (): Promise<{ ok: boolean; error?: string }> => {
    const st = saveStateRef.current;
    const nothingPending = saveTimer.current == null && retryTimer.current == null && (st === 'idle' || st === 'saved');
    if (nothingPending) return { ok: true };

    const proj = projectRef.current;
    const path = filePathRef.current;
    const target = proj && path ? { project: proj, filePath: path } : saveTarget.current;
    if (!target) return { ok: true }; // nothing open, nothing to flush

    if (saveTimer.current) {
      clearTimeout(saveTimer.current);
      saveTimer.current = null;
    }
    if (retryTimer.current) {
      clearTimeout(retryTimer.current);
      retryTimer.current = null;
    }
    // Supersede any in-flight autosave retry loop so it bails out on its
    // next continuation instead of racing this attempt's state updates.
    saveSeq.current += 1;
    setSaveState('saving');
    const result = await performSave(target.project, target.filePath, contentRef.current);
    if (result.ok) {
      saveTarget.current = null;
      setSaveError(null);
      setSaveState('saved');
      return { ok: true };
    }
    const reason = result.error ?? 'Unknown error';
    // eslint-disable-next-line no-console
    console.error(`[EditorPane] flush save failed for ${target.filePath}:`, result.error);
    setSaveError(reason);
    setSaveState('error');
    return { ok: false, error: reason };
  }, []);

  useImperativeHandle(ref, () => ({ flushPendingSave }), [flushPendingSave]);

  // Ctrl+S / Cmd+S: force an immediate save and prevent the browser's own
  // "Save Page As" dialog. Wired via a ref indirection (triggerManualSaveRef)
  // so this extension object is created exactly once and never forces a CM6
  // reconfigure on every render/keystroke. `Prec.highest` so it wins even if
  // some other extension also happens to bind Mod-s.
  const saveKeymapExtension = useMemo(
    () =>
      Prec.highest(
        keymap.of([
          {
            key: 'Mod-s',
            preventDefault: true,
            run: () => {
              triggerManualSaveRef.current();
              return true;
            },
          },
        ]),
      ),
    [],
  );
  const allExtensions = useMemo(() => [...extensions, saveKeymapExtension], [saveKeymapExtension]);

  // Load file content whenever the active file changes; flush any pending
  // autosave for the *previous* file first so a quick file switch never
  // silently drops an edit.
  useEffect(() => {
    if (saveTimer.current) {
      clearTimeout(saveTimer.current);
      saveTimer.current = null;
    }
    if (retryTimer.current) {
      clearTimeout(retryTimer.current);
      retryTimer.current = null;
    }
    saveSeq.current += 1; // supersede any in-flight retry loop for the old file
    const pending = saveTarget.current;
    if (pending) {
      performSave(pending.project, pending.filePath, contentRef.current).then((result) => {
        if (!result.ok) {
          // eslint-disable-next-line no-console
          console.error(`[EditorPane] flush-on-switch save failed for ${pending.filePath}:`, result.error);
        }
      });
    }
    saveTarget.current = null;
    setSaveState('idle');
    setSaveError(null);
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
      if (retryTimer.current) {
        clearTimeout(retryTimer.current);
        retryTimer.current = null;
      }
      saveTimer.current = setTimeout(() => {
        const target = saveTarget.current;
        saveTimer.current = null;
        if (!target) return;
        void runAutosaveWithRetry(target, nextContent);
      }, AUTOSAVE_DELAY_MS);
    },
    [project, filePath, runAutosaveWithRetry],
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

  // Diagnosable failure reason: shown as a title (tooltip) on the status
  // text, and console.error'd wherever the failure actually happens (see
  // runAutosaveWithRetry/flushPendingSave above) -- addresses the root cause
  // (a save that failed with NO error detail anywhere, not even console).
  const statusTitle = saveState === 'error' && saveError ? `Save failed: ${saveError}` : undefined;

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
        <button
          type="button"
          className="lt-btn lt-btn--sm lt-editor__savebtn"
          onClick={triggerManualSave}
          title="Save now (Ctrl+S)"
        >
          Save
        </button>
        <span className={`lt-editor__status lt-editor__status--${saveState}`} title={statusTitle}>
          {statusLabel}
        </span>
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
            extensions={allExtensions}
            onChange={handleChange}
            onStatistics={handleStatistics}
            onCreateEditor={handleCreateEditor}
          />
        )}
      </div>
    </div>
  );
});
