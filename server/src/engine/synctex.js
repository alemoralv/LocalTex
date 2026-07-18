// SyncTeX engine — spawns the native synctex.exe (MiKTeX 1.21, on PATH) to
// perform forward (source -> PDF) and inverse (PDF -> source) lookups.
//
// Primary implementation per plan section 9/14: native synctex.exe. The
// documented fallback (not implemented) is tdurieux/synctex-js, a pure-JS
// parser for .synctex.gz — see the FALLBACK note below. If synctex.exe ever
// proves unavailable/unreliable on a target host, synctex-js should be
// wired in behind the exact same synctexForward/synctexInverse contract so
// nothing above this module (routes/synctex.js, the frontend) needs to
// change.
//
// Coordinate convention (empirically confirmed against this MiKTeX build —
// see NOTES-M4.md for the worked example): both `synctex view` and
// `synctex edit` speak a coordinate system with the origin at the page's
// TOP-LEFT corner, x increasing rightward, y/v increasing DOWNWARD, in TeX
// big points (1 bp = 1/72 inch = 1 PDF point in magnitude, but the vertical
// axis is flipped relative to standard PDF user space, which is
// bottom-left-origin, y-up). This module returns/accepts synctex's native
// (top-down) coordinates unchanged — converting to/from PDF.js's
// bottom-up PDF-space and then to on-screen viewport pixels is the
// frontend's job (web/src/lib/synctex.ts), so this contract stays valid
// unchanged if a fallback engine is swapped in later.
//
// Path-spelling gotcha (see NOTES-M4.md): synctex.exe matches the `-i`
// source path against the exact `Input:` records it wrote into the
// .synctex.gz file. Empirically, on this Windows/MiKTeX build, an ABSOLUTE
// path matches regardless of slash direction (`/` vs `\`) or drive-letter
// case, but a RELATIVE path ("chapters/chapter3.tex") does NOT match even
// though that's the literal \input{...} argument — MiKTeX always records
// absolute paths in the Input: table. This module therefore always resolves
// the caller-supplied source path to an absolute path before invoking
// `synctex view`. (For a chapter/file build, the compiled wrapper .tex
// \inputs the real source file, so the resulting .synctex.gz's relevant
// Input: record is the REAL absolute source path, exactly as needed here —
// no special-casing of the wrapper is required.)

import { spawn } from 'node:child_process';

const SYNCTEX_BIN = 'synctex.exe';
const SYNCTEX_TIMEOUT_MS = 15000;

class SynctexTimeoutError extends Error {
  constructor(args) {
    super(`synctex.exe timed out after ${SYNCTEX_TIMEOUT_MS}ms: ${args.join(' ')}`);
    this.name = 'SynctexTimeoutError';
  }
}

/**
 * Spawns synctex.exe with the given argv (no shell — args are passed as an
 * array, so no manual quoting of Windows paths is needed/possible to get
 * wrong). Never scrubs env (plan section 2/14: NODE_EXTRA_CA_CERTS and PATH
 * must survive). synctex.exe's own exit code is NOT a reliable success
 * signal (it returns 0 even for "no match" cases like `SyncTeX Warning: No
 * tag for ...` — confirmed empirically) — callers must parse stdout.
 */
function runSynctex(args) {
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(SYNCTEX_BIN, args, {
        env: process.env,
        windowsHide: true,
      });
    } catch (err) {
      reject(err);
      return;
    }

    let stdout = '';
    let stderr = '';
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill('SIGKILL');
      reject(new SynctexTimeoutError(args));
    }, SYNCTEX_TIMEOUT_MS);

    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString('utf8');
    });
    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
  });
}

/**
 * Extracts the first "Output:...Page:...x:...y:...h:...v:...W:...H:..."
 * record from `synctex view`'s stdout. Records repeat (one per matching
 * box on the page); per the plan we only want the first/most-accurate one.
 * Returns null if there was no "SyncTeX result begin" block at all (the
 * no-match case — e.g. stdout only contains "SyncTeX Warning: No tag for
 * <file>" when the source path didn't match any Input: record).
 */
function parseForwardOutput(stdout) {
  const beginIdx = stdout.indexOf('SyncTeX result begin');
  if (beginIdx === -1) return null;
  const afterBegin = stdout.slice(beginIdx);

  const firstOutputIdx = afterBegin.indexOf('Output:');
  if (firstOutputIdx === -1) return null;
  const rest = afterBegin.slice(firstOutputIdx);

  // Isolate just the first record: up to the second "Output:" line (next
  // box) or "SyncTeX result end", whichever comes first.
  const secondOutputIdx = rest.indexOf('\nOutput:', 1);
  const endIdx = rest.indexOf('SyncTeX result end');
  let blockEnd = rest.length;
  if (secondOutputIdx !== -1) blockEnd = Math.min(blockEnd, secondOutputIdx);
  if (endIdx !== -1) blockEnd = Math.min(blockEnd, endIdx);
  const block = rest.slice(0, blockEnd);

  const num = (key) => {
    const m = block.match(new RegExp(`^${key}:\\s*(-?[\\d.]+)`, 'm'));
    return m ? Number(m[1]) : null;
  };

  const page = num('Page');
  const x = num('x');
  const y = num('y');
  const h = num('h');
  const v = num('v');
  const W = num('W');
  const H = num('H');
  if (page == null || h == null || v == null || W == null || H == null) return null;

  return { page, x, y, h, v, W, H };
}

/**
 * Extracts Input:/Line:/Column: from `synctex edit`'s stdout. Returns null
 * if there was no "SyncTeX result begin" block (no-match case — either a
 * plain "SyncTeX ERROR: ..." for a missing/invalid PDF, or simply no
 * matching record for coordinates far outside any typeset content).
 */
function parseInverseOutput(stdout) {
  const beginIdx = stdout.indexOf('SyncTeX result begin');
  if (beginIdx === -1) return null;
  const block = stdout.slice(beginIdx);

  const inputMatch = block.match(/^Input:(.+)$/m);
  const lineMatch = block.match(/^Line:(-?\d+)/m);
  const columnMatch = block.match(/^Column:(-?\d+)/m);
  if (!inputMatch || !lineMatch) return null;

  return {
    file: inputMatch[1].trim(),
    line: Number(lineMatch[1]),
    // synctex frequently has no column-level granularity for a box-level
    // match and reports -1 — callers should treat that as "line-only".
    column: columnMatch ? Number(columnMatch[1]) : -1,
  };
}

/**
 * Forward sync: given an absolute source file path + 1-based line/column,
 * finds where that source location was typeset in the given PDF.
 *
 * @param {object} opts
 * @param {string} opts.absSourcePath Absolute path to the real .tex source
 *   file (see the path-spelling note at the top of this file).
 * @param {number} opts.line 1-based source line.
 * @param {number} opts.col 1-based source column, or 0 if not relevant.
 * @param {string} opts.pdfPath Absolute path to the compiled PDF (its
 *   sibling <job>.synctex.gz is what synctex.exe actually reads).
 * @returns {Promise<{ok:true,page:number,x:number,y:number,h:number,v:number,W:number,H:number}|{ok:false,reason:string}>}
 */
export async function synctexForward({ absSourcePath, line, col, pdfPath }) {
  const args = ['view', '-i', `${line}:${col}:${absSourcePath}`, '-o', pdfPath];
  const { stdout, stderr } = await runSynctex(args);
  const parsed = parseForwardOutput(stdout);
  if (!parsed) {
    return { ok: false, reason: 'no_match', stdout, stderr };
  }
  return { ok: true, ...parsed };
}

/**
 * Inverse sync: given a 1-based page number + top-down (x,y) big-point
 * coordinates (synctex's native space — see the coordinate-convention note
 * at the top of this file), finds the source file/line/column that
 * typeset the content at that point.
 *
 * @param {object} opts
 * @param {number} opts.page 1-based page number.
 * @param {number} opts.x Top-down x (big points from the page's left edge).
 * @param {number} opts.y Top-down y (big points from the page's top edge).
 * @param {string} opts.pdfPath Absolute path to the compiled PDF.
 * @returns {Promise<{ok:true,file:string,line:number,column:number}|{ok:false,reason:string}>}
 */
export async function synctexInverse({ page, x, y, pdfPath }) {
  const args = ['edit', '-o', `${page}:${x}:${y}:${pdfPath}`];
  const { stdout, stderr } = await runSynctex(args);
  const parsed = parseInverseOutput(stdout);
  if (!parsed) {
    return { ok: false, reason: 'no_match', stdout, stderr };
  }
  return { ok: true, ...parsed };
}

// FALLBACK (not implemented — see plan section 9/14): if native
// synctex.exe ever proves unavailable on a target host, wire in
// tdurieux/synctex-js (pure JS .synctex.gz parser, MIT) here behind the
// exact same synctexForward({absSourcePath,line,col,pdfPath}) /
// synctexInverse({page,x,y,pdfPath}) function signatures, so
// routes/synctex.js and the frontend contract need zero changes. Native
// synctex.exe worked reliably in all testing this milestone (see
// NOTES-M4.md), so this was not exercised.
export { SynctexTimeoutError };
