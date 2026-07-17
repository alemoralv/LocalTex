// Center pane: CodeMirror 6 editor (codemirror-lang-latex highlighting).
// M0: empty placeholder pane. CodeMirror is wired up in M1.

export function EditorPane() {
  return (
    <div className="lt-pane lt-editor">
      <div className="lt-pane__header">Editor</div>
      <div className="lt-pane__placeholder">
        No file open. The CodeMirror 6 editor lands in M1.
      </div>
    </div>
  );
}
