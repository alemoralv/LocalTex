// Right pane: PDF.js viewer with SyncTeX overlay.
// M0: empty placeholder pane. pdfjs-dist is wired up in M3.

export function PdfViewer() {
  return (
    <div className="lt-pane lt-pdf">
      <div className="lt-pane__header">PDF Preview</div>
      <div className="lt-pane__placeholder">
        Nothing compiled yet. The PDF.js viewer lands in M3.
      </div>
    </div>
  );
}
