// Bottom log panel strip: Errors / Warnings / Raw log tabs with counts.
// Diagnostic rows come from the last compile's `diagnostics[]` (App.tsx
// owns that state); clicking a row with a known file+line calls
// `onJumpToLine` so App can open that file in the editor and scroll
// CodeMirror to the line. The Raw log tab lazily fetches GET
// /api/log?project=&job= the first time it's opened for a given job.
//
// Note (carried over from the M2 compile-engine notes): this thesis's
// pnc/commands.tex redefines \norm/\abs, which pdflatex reports as a real
// (harmless, pre-existing) LaTeX error on every single compile. That's not
// a regression — it's shown here like any other diagnostic, with no special
// casing.

import { useEffect, useState } from 'react';
import { fetchLog, type Diagnostic } from '../lib/api';

export interface LogPanelProps {
  project: string | null;
  /** Job name of the last compile (whichever produced `diagnostics`), used
   * for the Raw log tab's GET /api/log?project=&job= fetch. Null before any
   * compile has run. */
  job: string | null;
  diagnostics: Diagnostic[];
  /** Opens `file` in the editor and scrolls CodeMirror to `line` (1-based).
   * Only called for rows that have both a file and a line. */
  onJumpToLine: (file: string, line: number) => void;
  /** Post-v1 fix: App.tsx drives this panel's height via the log splitter
   * (inline style overrides the CSS fallback height). */
  style?: React.CSSProperties;
}

type Tab = 'errors' | 'warnings' | 'raw';

export function LogPanel({ project, job, diagnostics, onJumpToLine, style }: LogPanelProps) {
  const [tab, setTab] = useState<Tab>('errors');
  const [rawLog, setRawLog] = useState<string | null>(null);
  const [rawJob, setRawJob] = useState<string | null>(null);
  const [rawLoading, setRawLoading] = useState(false);
  const [rawError, setRawError] = useState<string | null>(null);

  const errors = diagnostics.filter((d) => d.level === 'error');
  const warnings = diagnostics.filter((d) => d.level === 'warning');

  // Switch back to Errors whenever a fresh compile lands with errors, so a
  // new failure is never hidden behind whichever tab happened to be open.
  useEffect(() => {
    if (errors.length > 0) setTab((t) => (t === 'raw' ? t : 'errors'));
    // Only react to identity changes of the diagnostics array (i.e. a new
    // compile result), not to `errors.length` alone.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [diagnostics]);

  useEffect(() => {
    if (tab !== 'raw' || !project || !job) return;
    if (rawJob === job && rawLog !== null) return; // already have this job's log
    let cancelled = false;
    setRawLoading(true);
    setRawError(null);
    fetchLog(project, job)
      .then((text) => {
        if (cancelled) return;
        setRawLog(text);
        setRawJob(job);
      })
      .catch((err) => {
        if (cancelled) return;
        setRawError(err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        if (!cancelled) setRawLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [tab, project, job, rawJob, rawLog]);

  function renderRows(rows: Diagnostic[], emptyLabel: string) {
    if (rows.length === 0) {
      return <div className="lt-logpanel__empty">{emptyLabel}</div>;
    }
    return (
      <div className="lt-logpanel__rows">
        {rows.map((d, i) => {
          const clickable = !!d.file && !!d.line;
          return (
            <div
              key={i}
              className={`lt-logpanel__row lt-logpanel__row--${d.level}${clickable ? ' lt-logpanel__row--clickable' : ''}`}
              onClick={() => clickable && onJumpToLine(d.file as string, d.line as number)}
            >
              <span className="lt-logpanel__loc">
                {d.file ?? '(unknown file)'}
                {d.line != null ? `:${d.line}` : ''}
              </span>
              <span className="lt-logpanel__msg">{d.message}</span>
            </div>
          );
        })}
      </div>
    );
  }

  return (
    <div className="lt-logpanel" style={style}>
      <div className="lt-logpanel__tabs">
        <button
          className={tab === 'errors' ? 'lt-logpanel__tab lt-logpanel__tab--active' : 'lt-logpanel__tab'}
          type="button"
          onClick={() => setTab('errors')}
        >
          Errors ({errors.length})
        </button>
        <button
          className={tab === 'warnings' ? 'lt-logpanel__tab lt-logpanel__tab--active' : 'lt-logpanel__tab'}
          type="button"
          onClick={() => setTab('warnings')}
        >
          Warnings ({warnings.length})
        </button>
        <button
          className={tab === 'raw' ? 'lt-logpanel__tab lt-logpanel__tab--active' : 'lt-logpanel__tab'}
          type="button"
          disabled={!job}
          onClick={() => setTab('raw')}
        >
          Raw log
        </button>
      </div>
      <div className="lt-logpanel__body">
        {diagnostics.length === 0 && tab !== 'raw' ? (
          <div className="lt-logpanel__empty">No compile has run yet.</div>
        ) : tab === 'errors' ? (
          renderRows(errors, 'No errors.')
        ) : tab === 'warnings' ? (
          renderRows(warnings, 'No warnings.')
        ) : rawLoading ? (
          <div className="lt-logpanel__empty">Loading log…</div>
        ) : rawError ? (
          <div className="lt-logpanel__empty">Failed to load log: {rawError}</div>
        ) : (
          <pre className="lt-logpanel__raw">{rawLog ?? ''}</pre>
        )}
      </div>
    </div>
  );
}
