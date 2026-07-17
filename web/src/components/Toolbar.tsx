// Top toolbar: render-depth buttons + Settings.
// M0: placeholder buttons only (no compile wiring yet — that's M2/M3).
// M5 adds the Settings panel this button opens.

export function Toolbar() {
  return (
    <div className="lt-toolbar">
      <span className="lt-toolbar__title">LocalTex</span>
      <button className="lt-btn" type="button" disabled>
        ▶ This file
      </button>
      <button className="lt-btn" type="button" disabled>
        ▶ This chapter
      </button>
      <button className="lt-btn lt-btn--accent" type="button" disabled>
        ▶ Whole (main)
      </button>
      <div className="lt-toolbar__spacer" />
      <button className="lt-btn" type="button" disabled>
        Settings
      </button>
    </div>
  );
}
