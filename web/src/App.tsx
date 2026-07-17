import { FileTree } from './components/FileTree';
import { EditorPane } from './components/EditorPane';
import { PdfViewer } from './components/PdfViewer';
import { Toolbar } from './components/Toolbar';
import { LogPanel } from './components/LogPanel';

// M0: empty three-pane shell (file tree / editor / PDF), top toolbar with
// placeholder render buttons + Settings, bottom log panel strip.
// Real content is wired up starting M1.
export function App() {
  return (
    <div className="lt-app">
      <Toolbar />
      <div className="lt-body">
        <FileTree />
        <EditorPane />
        <PdfViewer />
      </div>
      <LogPanel />
    </div>
  );
}
