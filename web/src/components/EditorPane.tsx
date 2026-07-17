// Center pane: CodeMirror 6 editor with LaTeX highlighting
// (codemirror-lang-latex), debounced autosave, and cursor tracking (the
// cursor position is needed later for forward SyncTeX in M4).

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import CodeMirror, { EditorView, type Statistics } from '@uiw/react-codemirror';
import { latex } from 'codemirror-lang-latex';
import { fetchFile, saveFile } from '../lib/api';

interface EditorPaneProps {
  project: string | null;
  filePath: string | null;
}

interface CursorPos {
  line: number;
  col: number;
}

type SaveState = 'idle' | 'dirty' | 'saving' | 'saved' | 'error';

const AUTOSAVE_DELAY_MS = 800;

// Dark editor theme derived from the design tokens in styles/tokens.css
// (hardcoded here for now, per plan section 8 — a live token-driven theme
// lands with the rest of theming in M5).
const editorTheme = EditorView.theme(
  {
    '&': {
      backgroundColor: '#1e2127', // --lt-editor-bg
      color: '#d8dbe2', // --lt-editor-text
      height: '100%',
      fontSize: '13px',
    },
    '.cm-content': {
      caretColor: '#5b8cff', // --lt-accent
      fontFamily: "'Cascadia Code', 'Consolas', monospace",
      padding: '8px 0',
    },
    '.cm-cursor, .cm-dropCursor': { borderLeftColor: '#5b8cff' },
    '&.cm-focused .cm-selectionBackground, .cm-selectionBackground, .cm-content ::selection': {
      backgroundColor: '#3a5480', // --lt-selection
    },
    '.cm-gutters': {
      backgroundColor: '#1b1e24', // --lt-surface
      color: '#565c68', // --lt-gutter
      border: 'none',
    },
    '.cm-activeLine': { backgroundColor: 'rgba(255,255,255,0.03)' },
    '.cm-activeLineGutter': { backgroundColor: 'rgba(255,255,255,0.05)' },
    '&.cm-editor.cm-focused': { outline: 'none' },
  },
  { dark: true },
);

const latexExtension = latex({
  enableAutocomplete: true,
  enableLinting: true,
  enableTooltips: true,
  autoCloseTags: true,
  autoCloseBrackets: true,
});

const extensions = [latexExtension];

export function EditorPane({ project, filePath }: EditorPaneProps) {
  const [content, setContent] = useState('');
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [saveState, setSaveState] = useState<SaveState>('idle');
  const [cursor, setCursor] = useState<CursorPos>({ line: 1, col: 1 });

  const contentRef = useRef(content);
  contentRef.current = content;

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

  const handleStatistics = useCallback((stats: Statistics) => {
    setCursor({
      line: stats.line.number,
      col: stats.selectionAsSingle.head - stats.line.from + 1,
    });
  }, []);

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
          />
        )}
      </div>
    </div>
  );
}
