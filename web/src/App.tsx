import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { FileTree } from './components/FileTree';
import { EditorPane, type JumpTarget } from './components/EditorPane';
import { PdfViewer } from './components/PdfViewer';
import { Toolbar } from './components/Toolbar';
import { LogPanel } from './components/LogPanel';
import {
  compile,
  fetchChapters,
  fetchProjects,
  type ChapterTarget,
  type CompileMode,
  type CompileTarget,
  type Diagnostic,
  type ProjectSummary,
} from './lib/api';
import { wsClient, type WsEvent } from './lib/ws';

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

  // M4 stub: PdfViewer calls this on a page double-click with the page
  // number and PDF-point coordinates already converted from viewport
  // space. Wiring it to POST /api/synctex/inverse (and focusing/scrolling
  // the editor to the returned file:line) is M4's job.
  const handlePdfDoubleClick = useCallback((_page: number, _x: number, _y: number) => {}, []);

  const canCompileChapter = useMemo(() => {
    if (!activeFile) return false;
    const norm = normalizeFragment(activeFile);
    return chapters.some((c) => normalizeFragment(c.path) === norm);
  }, [activeFile, chapters]);

  const showUndefinedRefHint = useMemo(() => {
    if (lastCompileTarget !== 'chapter') return false;
    return diagnostics.some((d) => /undefined/i.test(d.message));
  }, [lastCompileTarget, diagnostics]);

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
      />
      <div className="lt-body">
        <FileTree
          projects={projects}
          project={project}
          activeFile={activeFile}
          onProjectChange={handleProjectChange}
          onFileSelect={setActiveFile}
        />
        <EditorPane project={project} filePath={activeFile} diagnostics={diagnostics} jumpToLine={jumpToLine} />
        <PdfViewer pdfUrl={pdfUrl} reloadToken={reloadToken} onPdfDoubleClick={handlePdfDoubleClick} />
      </div>
      <LogPanel project={project} job={job} diagnostics={diagnostics} onJumpToLine={handleJumpToLine} />
    </div>
  );
}
