// Small, self-contained pdflatex .log -> diagnostics[] scanner (M2).
//
// Deliberately simpler than the archived CoffeeScript latex-log-parser (per
// plan_overleaf.md section 6): regex-driven, single pass, good enough to
// drive the M3 log panel's jump-to-line feature. Scans for:
//   - `! ...` LaTeX/TeX errors, paired with the following `l.<n>` marker
//   - `LaTeX Warning: ... on input line <n>.`
//   - `Overfull \hbox ...` / `Underfull \vbox ...` box warnings
//   - MiKTeX-prefixed fatal/error lines
//
// File attribution uses a lightweight "(...) file-stack" heuristic: pdflatex
// opens a file with `(<path>` and closes it with a bare `)`, so we track
// paren depth character-by-character and remember the nearest enclosing
// filename-shaped token. When that heuristic can't resolve a file (rare --
// e.g. a message emitted before any file was opened), diagnostics fall back
// to `fallbackFile` (the fragment/main path that was actually compiled).

import path from 'node:path';

const FILE_OPEN_RE = /^\(((?:[A-Za-z]:)?[^\s()]*\.(?:tex|sty|cls|cfg|clo|def|fd|ldf|bbl))/;
const MAX_DIAGNOSTICS = 300;

/**
 * Splits the log into lines and, for each line, records the "current open
 * file" per the paren-depth heuristic described above.
 */
function computeLineFileMap(logText) {
  const lines = logText.split(/\r\n|\r|\n/);
  const stack = []; // each entry: { file: string|null }
  const lineFile = new Array(lines.length);

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    let j = 0;
    while (j < line.length) {
      const ch = line[j];
      if (ch === '(') {
        const rest = line.slice(j);
        const m = FILE_OPEN_RE.exec(rest);
        if (m) {
          stack.push({ file: m[1] });
          j += m[0].length;
          continue;
        }
        stack.push({ file: null });
        j += 1;
        continue;
      }
      if (ch === ')') {
        if (stack.length) stack.pop();
        j += 1;
        continue;
      }
      j += 1;
    }

    let current = null;
    for (let k = stack.length - 1; k >= 0; k--) {
      if (stack[k].file) {
        current = stack[k].file;
        break;
      }
    }
    lineFile[i] = current;
  }

  return { lines, lineFile };
}

/** Normalizes a file token from the log to a project-relative forward-slash
 * path when it lives inside projectRoot; otherwise returns it unchanged
 * (e.g. MiKTeX system files, or the absolute path to the generated
 * .localtex-build wrapper .tex). */
function normalizeFile(file, projectRoot) {
  if (!file) return null;
  let normalized = file.replace(/\\/g, '/');
  if (projectRoot) {
    const rootNorm = projectRoot.replace(/\\/g, '/').replace(/\/$/, '');
    if (normalized.toLowerCase().startsWith(rootNorm.toLowerCase() + '/')) {
      normalized = normalized.slice(rootNorm.length + 1);
    }
  }
  return normalized;
}

/**
 * Parses a pdflatex .log file's text into a flat diagnostics list.
 * @param {string} logText
 * @param {{ projectRoot?: string, fallbackFile?: string }} [opts]
 * @returns {{ level: 'error'|'warning', file: string|null, line: number|null, message: string }[]}
 */
export function parseLog(logText, opts = {}) {
  const { projectRoot = null, fallbackFile = null } = opts;
  if (!logText) return [];

  const { lines, lineFile } = computeLineFileMap(logText);
  const diagnostics = [];

  const fileAt = (idx) => normalizeFile(lineFile[idx], projectRoot) || (fallbackFile ? fallbackFile.replace(/\\/g, '/') : null);

  const push = (level, idx, message, line) => {
    if (diagnostics.length >= MAX_DIAGNOSTICS) return;
    diagnostics.push({ level, file: fileAt(idx), line: line ?? null, message: message.trim() });
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];

    // 1. "! <error>" -- TeX/LaTeX fatal errors. The offending source line
    // usually appears a few lines later as "l.<n> ...".
    if (/^! /.test(line)) {
      const message = line.replace(/^!\s*/, '');
      let lineNo = null;
      for (let k = i + 1; k < Math.min(lines.length, i + 15); k++) {
        const lm = /^l\.(\d+)/.exec(lines[k]);
        if (lm) {
          lineNo = parseInt(lm[1], 10);
          break;
        }
        // Stop scanning ahead once another top-level message starts.
        if (/^! /.test(lines[k]) || /^LaTeX Warning:/.test(lines[k])) break;
      }
      push('error', i, message, lineNo);
      continue;
    }

    // 2. "LaTeX Warning: ... on input line <n>." (tolerate the message being
    // wrapped onto the next physical line by pdflatex's 79-col output).
    {
      let candidate = line;
      let joined = false;
      if (/^LaTeX Warning:/.test(candidate) && !/on input line \d+\.?/.test(candidate) && i + 1 < lines.length) {
        candidate = candidate + ' ' + lines[i + 1].trim();
        joined = true;
      }
      const wm = /^LaTeX Warning:\s*(.*?)\s*on input line (\d+)\.?/.exec(candidate);
      if (wm) {
        push('warning', joined ? i + 1 : i, wm[1], parseInt(wm[2], 10));
        continue;
      }
    }

    // Package warnings, e.g. "Package hyperref Warning: ... on input line 12."
    {
      const pm = /^Package (\S+) Warning:\s*(.*?)\s*on input line (\d+)\.?/.exec(line);
      if (pm) {
        push('warning', i, `Package ${pm[1]}: ${pm[2]}`, parseInt(pm[3], 10));
        continue;
      }
    }

    // 3. Overfull/Underfull \hbox or \vbox.
    {
      const bm = /^(Overfull|Underfull) \\(hbox|vbox) .*?(?:in paragraph at lines (\d+)--\d+|detected at line (\d+))/.exec(line);
      if (bm) {
        const lineNo = bm[3] ? parseInt(bm[3], 10) : bm[4] ? parseInt(bm[4], 10) : null;
        push('warning', i, line, lineNo);
        continue;
      }
    }

    // 4. MiKTeX-prefixed fatal/error lines (package install failures, etc.)
    if (/^MiKTeX(?: FATAL ERROR| problem report)?:/.test(line) || /^miktex-pdflatex:/.test(line)) {
      push('error', i, line, null);
      continue;
    }
  }

  if (diagnostics.length >= MAX_DIAGNOSTICS) {
    diagnostics.push({
      level: 'warning',
      file: fallbackFile ? fallbackFile.replace(/\\/g, '/') : null,
      line: null,
      message: `Diagnostics truncated at ${MAX_DIAGNOSTICS} entries; see the raw .log for the rest.`,
    });
  }

  return diagnostics;
}

export function basenameNoExt(p) {
  return path.basename(p, path.extname(p));
}
