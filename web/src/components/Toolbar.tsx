// Top toolbar: the three render buttons, main-file selector, Recompile,
// quick/full toggle, and busy-state feedback. Compile *state* (in-flight
// tracking, WS wiring, diagnostics, pdfUrl) lives in App.tsx — this
// component is a controlled view that only decides which buttons are
// enabled and forwards clicks via `onCompile`/`onRecompile`.

import { useEffect, useState } from 'react';
import { fetchTree, type CompileMode, type CompileTarget } from '../lib/api';

export interface ToolbarProps {
  project: string | null;
  /** Project-relative path of the file currently open in the editor, or
   * null if none is open. */
  activeFile: string | null;
  /** Currently selected main file (project-relative path), owned by App
   * and initialized from /api/projects' mainFile. */
  mainFile: string | null;
  onMainFileChange: (path: string) => void;
  mode: CompileMode;
  onModeChange: (mode: CompileMode) => void;
  /** True between a compile's WS compile:start and its matching
   * compile:done/compile:error — drives the busy spinner and disables every
   * render button (the server itself also rejects an overlapping compile
   * for the same project with HTTP 409; this keeps the UI from ever
   * provoking that in normal use). */
  compiling: boolean;
  /** Whether `activeFile` is one of `mainFile`'s \input targets (chapter,
   * notation, or appendix — anything the engine's chapter-classification
   * can assign a PreInput to), per GET /api/chapters. */
  canCompileChapter: boolean;
  /** Whether a previous compile exists for Recompile to repeat. */
  canRecompile: boolean;
  compileError: string | null;
  /** Set by App when the last chapter compile's diagnostics contained an
   * "undefined reference"-shaped warning. */
  showUndefinedRefHint: boolean;
  onCompile: (target: CompileTarget, path?: string) => void;
  onRecompile: () => void;
  /** Whether `activeFile` is a .tex file the "⇄ Locate in PDF" button/
   * Ctrl+Alt+J shortcut can forward-sync from. (Compile-state gating —
   * whether a job/synctex.gz actually exists — is handled by App via a
   * toast on click, same as the shortcut.) */
  canForwardSync: boolean;
  /** Forward SyncTeX (M4): editor cursor -> PDF location. */
  onForwardSync: () => void;
  /** Opens the theme settings slide-over (M5). */
  onOpenSettings: () => void;
  /** M6: per-project auto-recompile toggle (plan section 11/12), OFF by
   * default. When on, the server watches this project's tree and replays
   * the last compile target ~1.5s after a file change. */
  autoRecompileEnabled: boolean;
  onToggleAutoRecompile: () => void;
}

export function Toolbar({
  project,
  activeFile,
  mainFile,
  onMainFileChange,
  mode,
  onModeChange,
  compiling,
  canCompileChapter,
  canRecompile,
  compileError,
  showUndefinedRefHint,
  onCompile,
  onRecompile,
  canForwardSync,
  onForwardSync,
  onOpenSettings,
  autoRecompileEnabled,
  onToggleAutoRecompile,
}: ToolbarProps) {
  const [mainCandidates, setMainCandidates] = useState<string[]>([]);

  // Candidate main files: root-level .tex files in the project. Fetched
  // locally (same self-contained pattern FileTree/EditorPane use for their
  // own data) rather than threading another API result through App.
  useEffect(() => {
    if (!project) {
      setMainCandidates([]);
      return;
    }
    let cancelled = false;
    fetchTree(project)
      .then((nodes) => {
        if (cancelled) return;
        const roots = nodes
          .filter((n) => n.type === 'file' && n.name.toLowerCase().endsWith('.tex'))
          .map((n) => n.path);
        setMainCandidates(roots);
      })
      .catch(() => {
        if (!cancelled) setMainCandidates([]);
      });
    return () => {
      cancelled = true;
    };
  }, [project]);

  const isTex = !!activeFile && activeFile.toLowerCase().endsWith('.tex');
  const disabledAll = !project || compiling;

  return (
    <div className="lt-toolbar-wrap">
      <div className="lt-toolbar">
        <span className="lt-toolbar__title">LocalTex</span>

        <button
          className="lt-btn"
          type="button"
          disabled={disabledAll || !isTex}
          title={!isTex ? 'Open a .tex file to compile it standalone' : 'Compile only this file'}
          onClick={() => activeFile && onCompile('file', activeFile)}
        >
          ▶ This file
        </button>
        <button
          className="lt-btn"
          type="button"
          disabled={disabledAll || !isTex || !canCompileChapter}
          title={
            !isTex
              ? 'Open a .tex file'
              : !canCompileChapter
                ? "Not one of the main file's \\input targets"
                : 'Compile this chapter with correct numbering + cross-refs'
          }
          onClick={() => activeFile && onCompile('chapter', activeFile)}
        >
          ▶ This chapter
        </button>
        <button
          className="lt-btn lt-btn--accent"
          type="button"
          disabled={disabledAll}
          title="Compile the whole document (also refreshes cross-references)"
          onClick={() => onCompile('whole')}
        >
          ▶ Whole (main)
        </button>

        <button
          className="lt-btn"
          type="button"
          disabled={disabledAll || !canRecompile}
          title="Repeat the last compile"
          onClick={onRecompile}
        >
          ⟳ Recompile
        </button>

        <button
          className="lt-btn"
          type="button"
          disabled={!project || !canForwardSync}
          title="Scroll the PDF to the current editor line (Ctrl+Alt+J)"
          onClick={onForwardSync}
        >
          ⇄ Locate in PDF
        </button>

        <select
          className="lt-select lt-toolbar__main"
          value={mainFile ?? ''}
          disabled={disabledAll || mainCandidates.length === 0}
          onChange={(e) => onMainFileChange(e.target.value)}
          title="Main file used for Whole / cross-reference builds"
        >
          {mainFile && !mainCandidates.includes(mainFile) ? <option value={mainFile}>{mainFile}</option> : null}
          {mainCandidates.map((p) => (
            <option key={p} value={p}>
              {p}
            </option>
          ))}
        </select>

        <div className="lt-toolbar__modes" role="group" aria-label="Compile mode">
          <button
            type="button"
            className={mode === 'quick' ? 'lt-btn lt-btn--sm lt-btn--toggle-active' : 'lt-btn lt-btn--sm'}
            disabled={disabledAll}
            onClick={() => onModeChange('quick')}
            title="Quick: 1 pass"
          >
            Quick
          </button>
          <button
            type="button"
            className={mode === 'full' ? 'lt-btn lt-btn--sm lt-btn--toggle-active' : 'lt-btn lt-btn--sm'}
            disabled={disabledAll}
            onClick={() => onModeChange('full')}
            title="Full: 3 passes"
          >
            Full
          </button>
        </div>

        {compiling ? (
          <span className="lt-toolbar__spinner" aria-live="polite">
            <span className="lt-spinner" /> Compiling…
          </span>
        ) : null}

        <label
          className="lt-toolbar__autorecompile"
          title="Watch this project and recompile automatically ~1.5s after a file change (off by default)"
        >
          <input
            type="checkbox"
            checked={autoRecompileEnabled}
            disabled={!project}
            onChange={onToggleAutoRecompile}
          />
          Auto-recompile
        </label>

        <div className="lt-toolbar__spacer" />
        <button className="lt-btn" type="button" onClick={onOpenSettings} title="Theme settings">
          Settings
        </button>
      </div>
      {compileError ? <div className="lt-toolbar__banner lt-toolbar__banner--error">{compileError}</div> : null}
      {!compileError && showUndefinedRefHint ? (
        <div className="lt-toolbar__banner lt-toolbar__banner--hint">
          Run ▶ Whole (main) once to enable cross-references.
        </div>
      ) : null}
    </div>
  );
}
