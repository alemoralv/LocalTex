import { useEffect, useState } from 'react';
import { FileTree } from './components/FileTree';
import { EditorPane } from './components/EditorPane';
import { PdfViewer } from './components/PdfViewer';
import { Toolbar } from './components/Toolbar';
import { LogPanel } from './components/LogPanel';
import { fetchProjects, type ProjectSummary } from './lib/api';

// M1: real file tree + CodeMirror editor wired to the workspace/file APIs.
// Toolbar/PDF/log panes remain M0 placeholders until M2/M3.
export function App() {
  const [projects, setProjects] = useState<ProjectSummary[]>([]);
  const [project, setProject] = useState<string | null>(null);
  const [activeFile, setActiveFile] = useState<string | null>(null);

  useEffect(() => {
    fetchProjects()
      .then((list) => {
        setProjects(list);
        setProject((current) => current ?? list[0]?.id ?? null);
      })
      .catch(() => {
        // FileTree renders its own error state from its tree fetch; the
        // project list simply stays empty here.
      });
  }, []);

  function handleProjectChange(id: string) {
    setProject(id);
    setActiveFile(null);
  }

  return (
    <div className="lt-app">
      <Toolbar />
      <div className="lt-body">
        <FileTree
          projects={projects}
          project={project}
          activeFile={activeFile}
          onProjectChange={handleProjectChange}
          onFileSelect={setActiveFile}
        />
        <EditorPane project={project} filePath={activeFile} />
        <PdfViewer />
      </div>
      <LogPanel />
    </div>
  );
}
