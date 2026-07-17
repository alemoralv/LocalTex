// Bottom log panel strip: Errors / Warnings / raw log tabs, jump-to-line.
// M0: empty placeholder strip. Wired up to compile diagnostics in M3.

export function LogPanel() {
  return (
    <div className="lt-logpanel">
      <div className="lt-logpanel__tabs">
        <button className="lt-logpanel__tab lt-logpanel__tab--active" type="button" disabled>
          Errors
        </button>
        <button className="lt-logpanel__tab" type="button" disabled>
          Warnings
        </button>
        <button className="lt-logpanel__tab" type="button" disabled>
          Raw log
        </button>
      </div>
      <div className="lt-logpanel__body">No compile has run yet.</div>
    </div>
  );
}
