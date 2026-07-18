import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { FileTree } from './components/FileTree';
import { EditorPane, type JumpTarget } from './components/EditorPane';
import { PdfViewer, type HighlightTarget } from './components/PdfViewer';
import { Toolbar } from './components/Toolbar';
import { LogPanel } from './components/LogPanel';
import { SettingsPanel } from './components/SettingsPanel';
import {
  compile,
  fetchChapters,
  fetchConfig,
  fetchProjects,
  saveConfig,
  type ChapterTarget,
  type CompileMode,
  type CompileTarget,
  type Diagnostic,
  type ProjectSummary,
} from './lib/api';
import { wsClient, type WsEvent } from './lib/ws';
import { pdfPointToSynctexPoint, synctexForward, synctexInverse, SynctexError } from './lib/synctex';

/** Normalizes a project-relative .tex path for comparing an open file
 * against the main's \input targets (chapters/routes.js does the same
 * normalization server-side in lib/chapters.js) — case-insensitive .tex
 * suffix, no leading './'. */
function normalizeFragment(p: string): string {
  return p.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\.tex$/i, '');
}

interface LastCompile {
  target: CompileTarget;
  path?: string;
}

// App.tsx owns all compile-related state (this is the M3 "state lives at
// the top" hub): the active project/file, the selected main file, the
// chapter classification (for the Toolbar's "This chapter" gate), the
// in-flight/last compile, and the resulting pdfUrl/diagnostics/job that
// PdfViewer/LogPanel/EditorPane render. WS events are the source of truth
// for pdfUrl/job/compiling; the POST /api/compile response is the only
// source for diagnostics (the WS payload doesn't carry them — see
// NOTES-M2.md).
export function App() {
  const [projects, setProjects] = useState<ProjectSummary[]>([]);
  const [project, setProject] = useState<string | null>(null);
  const [activeFile, setActiveFile] = useState<string | null>(null);
  const [mainFile, setMainFile] = useState<string | null>(null);
  const [chapters, setChapters] = useState<ChapterTarget[]>([]);

  const [mode, setMode] = useState<CompileMode>('full');
  const [compiling, setCompiling] = useState(false);
  const [lastCompile, setLastCompile] = useState<LastCompile | null>(null);
  const [lastCompileTarget, setLastCompileTarget] = useState<CompileTarget | null>(null);

  const [pdfUrl, setPdfUrl] = useState<string | null>(null);
  const [reloadToken, setReloadToken] = useState(0);
  const [job, setJob] = useState<string | null>(null);
  const [diagnostics, setDiagnostics] = useState<Diagnostic[]>([]);
  const [compileError, setCompileError] = useState<string | null>(null);

  const [jumpToLine, setJumpToLine] = useState<JumpTarget | null>(null);

  // --- M5: theme settings slide-over ---------------------------------------
  const [settingsOpen, setSettingsOpen] = useState(false);

  // --- M6: per-project auto-recompile toggle --------------------------------
  // { [projectId]: boolean }, fetched once from GET /api/config on mount and
  // kept in sync locally on every toggle (optimistic, same pattern
  // handleCompile uses for `compiling`). Persisted via PUT /api/config
  // { autoRecompile: {...} } -- the server merges this over the persisted
  // `theme` slice rather than replacing the whole file (see NOTES-M5.md's
  // warning this was carrying forward, now resolved in routes/config.js).
  const [autoRecompileMap, setAutoRecompileMap] = useState<Record<string, boolean>>({});

  // --- M4: SyncTeX state ---------------------------------------------------
  // Live editor cursor, lifted from EditorPane via onCursorChange — the
  // input to forward sync (editor -> PDF).
  const [cursor, setCursor] = useState<{ line: number; col: number }>({ line: 1, col: 1 });
  // Forward-sync target handed to PdfViewer; it scrolls/flashes and then
  // auto-clears itself, so this only ever needs to be *set*, never cleared
  // from here.
  const [highlightTarget, setHighlightTarget] = useState<HighlightTarget | null>(null);
  // Small transient hint ("Compile first" / "No sync point here" / etc.) —
  // auto-dismisses itself after a few seconds via the CSS animation
  // duration below plus a matching JS timer.
  const [toast, setToast] = useState<{ message: string; nonce: number } | null>(null);
  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const showToast = useCallback((message: string) => {
    if (toastTimerRef.current != null) clearTimeout(toastTimerRef.current);
    setToast({ message, nonce: Date.now() });
    toastTimerRef.current = setTimeout(() => setToast(null), 3200);
  }, []);

  useEffect(
    () => () => {
      if (toastTimerRef.current != null) clearTimeout(toastTimerRef.current);
    },
    [],
  );

  /** Maps a SynctexError's backend error code to a short user-facing hint,
   * per plan section 12/M4's acceptance note ("Compile first" / "No sync
   * point here"). */
  const describeSynctexError = useCallback((err: unknown): string => {
    if (err instanceof SynctexError) {
      switch (err.code) {
        case 'no_synctex_data':
          return 'Compile first — no SyncTeX data for the last build yet.';
        case 'no_match':
          return 'No sync point here.';
        case 'path_not_found':
          return 'That file was not part of the last compile.';
        default:
          return `SyncTeX error (${err.code}).`;
      }
    }
    return 'SyncTeX request failed.';
  }, []);

  // Keep a ref mirror of state SyncTeX handlers need but shouldn't force a
  // re-subscription/re-bind for — same pattern as projectRef below.
  const jobRef = useRef(job);
  jobRef.current = job;
  const activeFileRef = useRef(activeFile);
  activeFileRef.current = activeFile;
  const cursorRef = useRef(cursor);
  cursorRef.current = cursor;

  // WS event handlers key their project check off the *latest* project,
  // not whatever it was when the subscription effect ran once on mount.
  const projectRef = useRef(project);
  projectRef.current = project;

  useEffect(() => {
    fetchProjects()
      .then((list) => {
        setProjects(list);
        setProject((current) => current ?? list[0]?.id ?? null);
      })
      .catch(() => {
        // FileTree/Toolbar surface their own fetch errors; the project
        // list just stays empty here.
      });
  }, []);

  // M6: load the persisted auto-recompile map once on mount. If the server
  // is unreachable, everything just stays off (fail-closed default, matches
  // "OFF by default").
  useEffect(() => {
    fetchConfig()
      .then((cfg) => setAutoRecompileMap(cfg.autoRecompile ?? {}))
      .catch(() => {});
  }, []);

  // Reset per-project UI/compile state whenever the selected project
  // changes, and (re-)default mainFile from that project's summary.
  useEffect(() => {
    setActiveFile(null);
    setLastCompile(null);
    setLastCompileTarget(null);
    setPdfUrl(null);
    setJob(null);
    setDiagnostics([]);
    setCompileError(null);
    setJumpToLine(null);
    if (!project) {
      setMainFile(null);
      return;
    }
    const summary = projects.find((p) => p.id === project);
    setMainFile(summary?.mainFile ?? 'main.tex');
  }, [project, projects]);

  // Chapter/appendix/notation classification of mainFile's \input targets,
  // used only to gate the Toolbar's "This chapter" button.
  useEffect(() => {
    if (!project || !mainFile) {
      setChapters([]);
      return;
    }
    let cancelled = false;
    fetchChapters(project, mainFile)
      .then((res) => {
        if (!cancelled) setChapters(res.targets);
      })
      .catch(() => {
        if (!cancelled) setChapters([]);
      });
    return () => {
      cancelled = true;
    };
  }, [project, mainFile]);

  // Single shared WS subscription for the whole app: drives `compiling`,
  // `pdfUrl`/`job`/`reloadToken` (compile:done), and `compileError`
  // (compile:error). Filters on the *current* project so a stray event for
  // a project the user has since switched away from doesn't clobber state.
  useEffect(() => {
    return wsClient.subscribe((event: WsEvent) => {
      if (event.type === 'compile:start') {
        if (event.project === projectRef.current) setCompiling(true);
      } else if (event.type === 'compile:done') {
        if (event.project === projectRef.current) {
          setCompiling(false);
          setJob(event.job);
          setPdfUrl(event.pdfUrl);
          setReloadToken((n) => n + 1);
          setCompileError(null);
        }
      } else if (event.type === 'compile:error') {
        if (event.project === projectRef.current) {
          setCompiling(false);
          setCompileError(event.error);
        }
      }
    });
  }, []);

  const handleProjectChange = useCallback((id: string) => {
    setProject(id);
  }, []);

  // M6: FileTree calls this after "New project", a zip upload (which
  // creates a project), or a plain-file upload (project list itself doesn't
  // change then, but re-fetching is harmless/cheap). When a new project id
  // is given, switch to it -- the [project, projects] effect above already
  // handles resetting activeFile/compile state and re-defaulting mainFile.
  const handleProjectsChanged = useCallback((newProjectId?: string) => {
    fetchProjects()
      .then((list) => {
        setProjects(list);
        if (newProjectId) setProject(newProjectId);
      })
      .catch(() => {
        // FileTree already toasted the underlying error if this was
        // triggered by a failed create/upload; a failed re-list here just
        // means the tree/switcher show slightly stale data until next load.
      });
  }, []);

  // M6: per-project auto-recompile toggle, optimistic update + debounce-free
  // PUT (this is a discrete on/off click, not a continuously-dragged
  // control like the theme color pickers, so no debounce is needed).
  const handleToggleAutoRecompile = useCallback(() => {
    if (!project) return;
    setAutoRecompileMap((prev) => {
      const next = { ...prev, [project]: !prev[project] };
      saveConfig({ autoRecompile: next }).catch(() => {
        showToast('Failed to save auto-recompile setting.');
      });
      return next;
    });
  }, [project, showToast]);

  const handleCompile = useCallback(
    (target: CompileTarget, path?: string) => {
      if (!project || compiling) return;
      setCompileError(null);
      setCompiling(true); // optimistic; WS compile:start corroborates moments later
      setLastCompile({ target, path });
      compile({ project, target, path, main: mainFile ?? undefined, mode })
        .then((result) => {
          // WS compile:done/error already updates compiling/pdfUrl/job/
          // reloadToken/compileError for the happy path; the HTTP response
          // is the only place diagnostics come from (not on the WS event).
          setDiagnostics(result.diagnostics);
          setLastCompileTarget(target);
          if (!result.ok && result.error) setCompileError(result.error);
        })
        .catch((err) => {
          // Covers HTTP-level failures the WS broadcast might miss (e.g. a
          // 409 from an overlapping request, or a network error) — belt and
          // suspenders alongside the WS-driven path above.
          setCompiling(false);
          setCompileError(err instanceof Error ? err.message : String(err));
        });
    },
    [project, compiling, mainFile, mode],
  );

  const handleRecompile = useCallback(() => {
    if (!lastCompile) return;
    handleCompile(lastCompile.target, lastCompile.path);
  }, [lastCompile, handleCompile]);

  const handleMainFileChange = useCallback((path: string) => {
    setMainFile(path);
  }, []);

  const handleJumpToLine = useCallback((file: string, line: number) => {
    setActiveFile(file);
    setJumpToLine({ line, nonce: Date.now() });
  }, []);

  // Inverse SyncTeX (PDF -> editor): PdfViewer calls this on a page
  // double-click with the page number, the click position in PDF-point
  // space (bottom-left origin, y-up), and that page's height in PDF
  // points. Converts to synctex's native top-down space, resolves against
  // the *last compiled job's* PDF (M3 already tracks it in `job`), and on
  // a match reuses the exact same jump-to-line plumbing LogPanel already
  // drives (no new editor-side code needed).
  const handlePdfDoubleClick = useCallback(
    (page: number, pdfX: number, pdfY: number, pageHeightPt: number) => {
      if (!project || !jobRef.current) {
        showToast('Compile first — no SyncTeX data for the last build yet.');
        return;
      }
      const { x, y } = pdfPointToSynctexPoint(pdfX, pdfY, pageHeightPt);
      synctexInverse({ project, job: jobRef.current, page, x, y })
        .then((res) => {
          handleJumpToLine(res.file, res.line);
        })
        .catch((err) => {
          showToast(describeSynctexError(err));
        });
    },
    [project, showToast, describeSynctexError, handleJumpToLine],
  );

  // Forward SyncTeX (editor -> PDF): triggered by the toolbar's
  // "⇄ Locate in PDF" button or the Ctrl+Alt+J shortcut. Uses the live
  // editor cursor (lifted from EditorPane via onCursorChange) against the
  // last compiled job's PDF — same "sync runs against THAT job" rule as
  // the inverse direction.
  const handleForwardSync = useCallback(() => {
    const currentJob = jobRef.current;
    const currentFile = activeFileRef.current;
    if (!project || !currentJob) {
      showToast('Compile first — no SyncTeX data for the last build yet.');
      return;
    }
    if (!currentFile || !currentFile.toLowerCase().endsWith('.tex')) {
      showToast('Open a .tex file to locate it in the PDF.');
      return;
    }
    const { line, col } = cursorRef.current;
    synctexForward({ project, job: currentJob, path: currentFile, line, col })
      .then((res) => {
        setHighlightTarget({ page: res.page, h: res.h, v: res.v, W: res.W, H: res.H, nonce: Date.now() });
      })
      .catch((err) => {
        showToast(describeSynctexError(err));
      });
  }, [project, showToast, describeSynctexError]);

  // Global keyboard shortcut: Ctrl+Alt+J triggers forward sync from
  // wherever focus currently is (the editor, typically).
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.ctrlKey && e.altKey && !e.shiftKey && !e.metaKey && (e.key === 'j' || e.key === 'J')) {
        e.preventDefault();
        handleForwardSync();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [handleForwardSync]);

  const handleCursorChange = useCallback((pos: { line: number; col: number }) => {
    setCursor(pos);
  }, []);

  const canCompileChapter = useMemo(() => {
    if (!activeFile) return false;
    const norm = normalizeFragment(activeFile);
    return chapters.some((c) => normalizeFragment(c.path) === norm);
  }, [activeFile, chapters]);

  const showUndefinedRefHint = useMemo(() => {
    if (lastCompileTarget !== 'chapter') return false;
    return diagnostics.some((d) => /undefined/i.test(d.message));
  }, [lastCompileTarget, diagnostics]);

  const autoRecompileEnabled = !!(project && autoRecompileMap[project]);

  return (
    <div className="lt-app">
      <Toolbar
        project={project}
        activeFile={activeFile}
        mainFile={mainFile}
        onMainFileChange={handleMainFileChange}
        mode={mode}
        onModeChange={setMode}
        compiling={compiling}
        canCompileChapter={canCompileChapter}
        canRecompile={!!lastCompile}
        compileError={compileError}
        showUndefinedRefHint={showUndefinedRefHint}
        onCompile={handleCompile}
        onRecompile={handleRecompile}
        canForwardSync={!!activeFile && activeFile.toLowerCase().endsWith('.tex')}
        onForwardSync={handleForwardSync}
        onOpenSettings={() => setSettingsOpen(true)}
        autoRecompileEnabled={autoRecompileEnabled}
        onToggleAutoRecompile={handleToggleAutoRecompile}
      />
      <div className="lt-body">
        <FileTree
          projects={projects}
          project={project}
          activeFile={activeFile}
          onProjectChange={handleProjectChange}
          onFileSelect={setActiveFile}
          onProjectsChanged={handleProjectsChanged}
          onToast={showToast}
        />
        <EditorPane
          project={project}
          filePath={activeFile}
          diagnostics={diagnostics}
          jumpToLine={jumpToLine}
          onCursorChange={handleCursorChange}
        />
        <PdfViewer
          pdfUrl={pdfUrl}
          reloadToken={reloadToken}
          onPdfDoubleClick={handlePdfDoubleClick}
          highlightTarget={highlightTarget}
        />
      </div>
      <LogPanel project={project} job={job} diagnostics={diagnostics} onJumpToLine={handleJumpToLine} />
      <SettingsPanel open={settingsOpen} onClose={() => setSettingsOpen(false)} />
      {toast ? (
        <div className="lt-toast" key={toast.nonce} role="status" aria-live="polite">
          {toast.message}
        </div>
      ) : null}
    </div>
  );
}
