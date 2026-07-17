// Left pane: project switcher + file tree + upload zone.
// M0: empty placeholder pane. Wired up to GET /api/tree in M1.

export function FileTree() {
  return (
    <div className="lt-pane lt-filetree">
      <div className="lt-pane__header">Files</div>
      <div className="lt-pane__placeholder">
        No project loaded yet. File tree lands in M1.
      </div>
    </div>
  );
}
