import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { FileTree } from './components/FileTree';
import { EditorPane, type EditorPaneHandle, type JumpTarget } from './components/EditorPane';
import { PdfViewer, type HighlightTarget } from './components/PdfViewer';
import { Toolbar } from './components/Toolbar';
import { LogPanel } from './components/LogPanel';
import { SettingsPanel } from './components/SettingsPanel';
import { Splitter } from './components/Splitter';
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

// --- Post-v1 fix: resizable panes -----------------------------------------
// Sizes (tree/PDF pane widths in px, log panel height in px) are owned here
// (the only place that sees every pane's current size at once, needed to
// clamp one pane's drag against its neighbors' minimums) and persisted to
// localStorage -- "instant", not the disk-backed localtex.config.json M5
// built for the theme (plan's FIX 3 explicitly says config-file persistence
// is not required here).
const PANE_SIZES_STORAGE_KEY = 'localtex.paneSizes.v1';
const SPLITTER_PX = 6;
const DEFAULT_TREE_WIDTH = 240;
const DEFAULT_LOG_HEIGHT = 160;
const MIN_TREE_WIDTH = 160;
const MIN_EDITOR_WIDTH = 320;
const MIN_PDF_WIDTH = 280;
const MIN_LOG_HEIGHT = 80;

interface PaneSizes {
  treeWidth: number;
  pdfWidth: number;
  logHeight: number;
}

/** Matches the pane's pre-splitter CSS default (45% of the body width) so a
 * first-ever load (nothing in localStorage yet) looks identical to before
 * this fix. Falls back to a fixed px value if `window` is unavailable. */
function defaultPdfWidth(): number {
  if (typeof window === 'undefined') return 560;
  return Math.round(window.innerWidth * 0.45);
}

function clampNum(v: number, lo: number, hi: number): number {
  return Math.min(Math.max(v, lo), Math.max(lo, hi));
}

function loadPaneSizes(): PaneSizes {
  const fallback: PaneSizes = { treeWidth: DEFAULT_TREE_WIDTH, pdfWidth: defaultPdfWidth(), logHeight: DEFAULT_LOG_HEIGHT };
  try {
    const raw = localStorage.getItem(PANE_SIZES_STORAGE_KEY);
    if (!raw) return fallback;
    const parsed = JSON.parse(raw) as Partial<PaneSizes>;
    return {
      treeWidth: Number.isFinite(parsed.treeWidth) ? (parsed.treeWidth as number) : fallback.treeWidth,
      pdfWidth: Number.isFinite(parsed.pdfWidth) ? (parsed.pdfWidth as number) : fallback.pdfWidth,
      logHeight: Number.isFinite(parsed.logHeight) ? (parsed.logHeight as number) : fallback.logHeight,
    };
  } catch {
    return fallback;
  }
}

function savePaneSizes(sizes: PaneSizes): void {
  try {
    localStorage.setItem(PANE_SIZES_STORAGE_KEY, JSON.stringify(sizes));
  } catch {
    // Best-effort -- e.g. localStorage disabled/full. Sizes just won't
    // survive a reload; nothing else depends on this succeeding.
  }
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

  // --- Post-v1 fix: resizable panes ----------------------------------------
  // Imperative handle onto EditorPane, used by handleCompile (FIX 2) to
  // flush any pending/dirty/errored save before every compile POST.
  const editorRef = useRef<EditorPaneHandle | null>(null);

  const bodyRef = useRef<HTMLDivElement | null>(null);
  const [paneSizes, setPaneSizes] = useState<PaneSizes>(loadPaneSizes);
  const paneSizesRef = useRef(paneSizes);
  paneSizesRef.current = paneSizes;

  const handleTreeDrag = useCallback((delta: number) => {
    setPaneSizes((prev) => {
      const bodyWidth = bodyRef.current?.clientWidth ?? window.innerWidth;
      const maxTree = bodyWidth - SPLITTER_PX * 2 - prev.pdfWidth - MIN_EDITOR_WIDTH;
      const treeWidth = clampNum(prev.treeWidth + delta, MIN_TREE_WIDTH, maxTree);
      if (treeWidth === prev.treeWidth) return prev;
      return { ...prev, treeWidth };
    });
  }, []);

  const handlePdfDrag = useCallback((delta: number) => {
    setPaneSizes((prev) => {
      const bodyWidth = bodyRef.current?.clientWidth ?? window.innerWidth;
      const maxPdf = bodyWidth - SPLITTER_PX * 2 - prev.treeWidth - MIN_EDITOR_WIDTH;
      // Dragging this splitter right shrinks the PDF pane (grows the
      // editor); dragging left grows it -- opposite sign from the tree
      // splitter, since the PDF pane sits to the *right* of its splitter.
      const pdfWidth = clampNum(prev.pdfWidth - delta, MIN_PDF_WIDTH, maxPdf);
      if (pdfWidth === prev.pdfWidth) return prev;
      return { ...prev, pdfWidth };
    });
  }, []);

  const handleLogDrag = useCallback((delta: number) => {
    setPaneSizes((prev) => {
      const maxLog = Math.round(window.innerHeight * 0.6);
      // The splitter sits above the log panel: dragging up (negative delta)
      // grows it, dragging down shrinks it.
      const logHeight = clampNum(prev.logHeight - delta, MIN_LOG_HEIGHT, maxLog);
      if (logHeight === prev.logHeight) return prev;
      return { ...prev, logHeight };
    });
  }, []);

  // Persist on drag end (not on every drag-move -- "instant" persistence
  // means no debounce/server-round-trip delay, not "write localStorage on
  // every pixel of movement") and nudge resize-sensitive consumers
  // (PdfViewer's fit-width re-measurement) via a synthetic window resize.
  const handleSplitterDragEnd = useCallback(() => {
    savePaneSizes(paneSizesRef.current);
    window.dispatchEvent(new Event('resize'));
  }, []);

  const resetTreeWidth = useCallback(() => {
    setPaneSizes((prev) => {
      const next = { ...prev, treeWidth: DEFAULT_TREE_WIDTH };
      savePaneSizes(next);
      return next;
    });
    window.dispatchEvent(new Event('resize'));
  }, []);

  const resetPdfWidth = useCallback(() => {
    setPaneSizes((prev) => {
      const next = { ...prev, pdfWidth: defaultPdfWidth() };
      savePaneSizes(next);
      return next;
    });
    window.dispatchEvent(new Event('resize'));
  }, []);

  const resetLogHeight = useCallback(() => {
    setPaneSizes((prev) => {
      const next = { ...prev, logHeight: DEFAULT_LOG_HEIGHT };
      savePaneSizes(next);
      return next;
    });
    window.dispatchEvent(new Event('resize'));
  }, []);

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

  // Post-v1 fix (FIX 2 -- correctness guarantee): /api/compile builds from
  // whatever is on DISK. Nothing used to flush the editor's pending/dirty/
  // failed autosave before that POST, so a compile could (and, per the
  // diagnosed bug, did) render the PDF from stale content while the editor
  // showed "Save failed" with no indication the PDF was now wrong. Every
  // compile path in this app funnels through this one handleCompile
  // (Toolbar's three render buttons, Recompile) so awaiting
  // editorRef.current.flushPendingSave() here covers all of them, including
  // a paste-then-click-compile within the 800ms autosave debounce window --
  // flushPendingSave cancels that pending debounce and does one fresh save
  // attempt for the current content before this function's own compile()
  // call ever fires. (The M6 auto-recompile toggle does NOT go through this
  // handler -- it's a server-side chokidar watch on disk, see
  // server/src/lib/autoRecompile.js; it can only ever see what the last
  // successful PUT /api/file wrote, so there's no separate "stale content"
  // failure mode to guard there.)
  const handleCompile = useCallback(
    (target: CompileTarget, path?: string) => {
      if (!project || compiling) return;
      setCompileError(null);
      setCompiling(true); // optimistic; also covers the flush below in the busy indicator
      void (async () => {
        const flush = editorRef.current
          ? await editorRef.current.flushPendingSave()
          : { ok: true as const };
        if (!flush.ok) {
          setCompiling(false);
          showToast(
            `Save failed (${flush.error ?? 'unknown error'}) — compile aborted so it wouldn't build stale content.`,
          );
          return;
        }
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
            // 409 from an overlapping request, or a network error) — belt
            // and suspenders alongside the WS-driven path above.
            setCompiling(false);
            setCompileError(err instanceof Error ? err.message : String(err));
          });
      })();
    },
    [project, compiling, mainFile, mode, showToast],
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

  // Post-v1 fix: surfaces a give-up autosave failure (after EditorPane's own
  // 2 retries) via the existing toast, since the editor header's status text
  // alone is easy to miss if focus is elsewhere (e.g. the user already
  // clicked over to the PDF pane).
  const handleSaveError = useCallback(
    (filePath: string, reason: string) => {
      showToast(`Autosave failed for ${filePath}: ${reason}`);
    },
    [showToast],
  );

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
      <div className="lt-body" ref={bodyRef}>
        <FileTree
          projects={projects}
          project={project}
          activeFile={activeFile}
          onProjectChange={handleProjectChange}
          onFileSelect={setActiveFile}
          onProjectsChanged={handleProjectsChanged}
          onToast={showToast}
          style={{ width: paneSizes.treeWidth }}
        />
        <Splitter
          orientation="vertical"
          ariaLabel="Resize file tree"
          onDrag={handleTreeDrag}
          onDragEnd={handleSplitterDragEnd}
          onReset={resetTreeWidth}
        />
        <EditorPane
          ref={editorRef}
          project={project}
          filePath={activeFile}
          diagnostics={diagnostics}
          jumpToLine={jumpToLine}
          onCursorChange={handleCursorChange}
          onSaveError={handleSaveError}
        />
        <Splitter
          orientation="vertical"
          ariaLabel="Resize PDF preview"
          onDrag={handlePdfDrag}
          onDragEnd={handleSplitterDragEnd}
          onReset={resetPdfWidth}
        />
        <PdfViewer
          pdfUrl={pdfUrl}
          reloadToken={reloadToken}
          onPdfDoubleClick={handlePdfDoubleClick}
          highlightTarget={highlightTarget}
          style={{ width: paneSizes.pdfWidth }}
        />
      </div>
      <Splitter
        orientation="horizontal"
        ariaLabel="Resize log panel"
        onDrag={handleLogDrag}
        onDragEnd={handleSplitterDragEnd}
        onReset={resetLogHeight}
      />
      <LogPanel
        project={project}
        job={job}
        diagnostics={diagnostics}
        onJumpToLine={handleJumpToLine}
        style={{ height: paneSizes.logHeight }}
      />
      <SettingsPanel open={settingsOpen} onClose={() => setSettingsOpen(false)} />
      {toast ? (
        <div className="lt-toast" key={toast.nonce} role="status" aria-live="polite">
          {toast.message}
        </div>
      ) : null}
    </div>
  );
}
