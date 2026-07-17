// Shared compile orchestration: validates a compile request, serializes
// concurrent compiles per project, runs the engine, broadcasts WS lifecycle
// events, and remembers the last-requested target per project.
//
// Extracted out of routes/compile.js in M6 so both POST /api/compile (the
// HTTP route, now a thin adapter over performCompile()) and the new
// auto-recompile watcher (lib/autoRecompile.js) share exactly one
// in-flight-tracking + broadcast implementation -- an auto-triggered
// recompile must be invisible to a concurrent manual compile (and vice
// versa), which only works if both paths touch the same `inFlight` Set.

import fs from 'node:fs';
import path from 'node:path';
import { getProjectDir, resolveSafePath, PathTraversalError } from './workspace.js';
import { detectMainFile } from '../routes/projects.js';
import { runCompile } from '../engine/compile.js';
import { broadcast } from './wsHub.js';

export const VALID_TARGETS = new Set(['whole', 'file', 'chapter']);
export const JOB_NAME_RE = /^[A-Za-z0-9_-]+$/;

// One compile at a time per project (plan section 6/7): a second request
// for a project that's already compiling is rejected outright (HTTP 409 at
// the route layer; a no-throw "queue one" at the auto-recompile layer -- see
// lib/autoRecompile.js) rather than queued here.
const inFlight = new Set();

// Last-requested compile target per project (plan section 11/12: "track
// last target per project in memory; if none, skip"). Recorded on every
// *validated* request (success or eventual engine failure -- a request that
// got far enough to actually start compiling), not just successful ones, so
// retrying a fix via auto-recompile keeps replaying the same target.
const lastTarget = new Map();

export function isCompiling(projectId) {
  return inFlight.has(projectId);
}

export function getLastTarget(projectId) {
  return lastTarget.get(projectId) ?? null;
}

export function isValidProjectId(id) {
  return typeof id === 'string' && id.length > 0 && !id.includes('/') && !id.includes('\\') && !id.includes('..');
}

function sanitizeJobName(name) {
  return String(name).replace(/[^A-Za-z0-9_-]/g, '_');
}

export function defaultJobName(target, main, fragRel) {
  if (target === 'whole') {
    return sanitizeJobName(path.basename(main, path.extname(main)));
  }
  const base = sanitizeJobName(path.basename(fragRel, path.extname(fragRel)));
  return `${target}_${base}`;
}

/** Thrown for every validation/business-rule failure; `code` is the same
 * short string the old inline route handler used to send as the `error`
 * field, so callers can map it to an HTTP status 1:1. */
export class CompileRequestError extends Error {
  constructor(code) {
    super(code);
    this.code = code;
  }
}

/**
 * Validates + runs a single compile end-to-end. Same logic
 * routes/compile.js's POST /api/compile handler used to inline; now the one
 * place both that route and the auto-recompile watcher call.
 *
 * @param {object} opts
 * @param {string} opts.project
 * @param {'whole'|'file'|'chapter'} opts.target
 * @param {string} [opts.path] fragment path, required unless target==='whole'
 * @param {string} [opts.main] defaults to detectMainFile(projectDir) || 'main.tex'
 * @param {'quick'|'full'} [opts.mode] defaults to 'full'
 * @param {boolean} [opts.recordLastTarget=true] set false when *replaying* a
 *   remembered target (auto-recompile) so the replay doesn't re-record
 *   itself as "the last target" (harmless either way, but keeps the map's
 *   semantics -- "last thing a human/UI asked for" -- exact).
 * @returns {Promise<{ok:boolean, pdfUrl:string|null, job:string, diagnostics:any[], durationMs:number, error:string|null}>}
 */
export async function performCompile(opts) {
  const projectId = opts.project;
  const target = opts.target;
  const rawPath = opts.path;
  const mainArg = opts.main;
  const mode = opts.mode === 'quick' ? 'quick' : 'full';
  const recordLastTarget = opts.recordLastTarget !== false;

  if (!isValidProjectId(projectId)) throw new CompileRequestError('invalid_project');
  const projectDir = getProjectDir(projectId);
  if (!fs.existsSync(projectDir) || !fs.statSync(projectDir).isDirectory()) {
    throw new CompileRequestError('project_not_found');
  }

  if (!VALID_TARGETS.has(target)) throw new CompileRequestError('invalid_target');

  const main = typeof mainArg === 'string' && mainArg ? mainArg : detectMainFile(projectDir) || 'main.tex';
  try {
    resolveSafePath(projectDir, main);
  } catch (err) {
    if (err instanceof PathTraversalError) throw new CompileRequestError('invalid_main');
    throw err;
  }
  if (!fs.existsSync(path.join(projectDir, main))) throw new CompileRequestError('main_not_found');

  let fragRel = null;
  if (target !== 'whole') {
    if (typeof rawPath !== 'string' || rawPath.length === 0) throw new CompileRequestError('missing_path');
    let resolved;
    try {
      resolved = resolveSafePath(projectDir, rawPath);
    } catch (err) {
      if (err instanceof PathTraversalError) throw new CompileRequestError('invalid_path');
      throw err;
    }
    if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) throw new CompileRequestError('path_not_found');
    fragRel = rawPath.replace(/\\/g, '/');
  }

  if (inFlight.has(projectId)) throw new CompileRequestError('compile_in_progress');
  inFlight.add(projectId);

  const jobName = defaultJobName(target, main, fragRel || main);
  if (recordLastTarget) {
    lastTarget.set(projectId, { target, path: fragRel ?? undefined, main, mode });
  }

  broadcast({ type: 'compile:start', project: projectId, target, job: jobName });

  try {
    const result = await runCompile({
      projectRoot: projectDir,
      main,
      target,
      path: fragRel,
      jobName,
      mode,
    });

    const job = result.job || jobName;
    const pdfUrl = result.pdfPath
      ? `/pdf/${encodeURIComponent(projectId)}/${encodeURIComponent(job)}.pdf`
      : null;

    if (result.ok) {
      broadcast({ type: 'compile:done', project: projectId, target, job, ok: true, pdfUrl });
    } else {
      broadcast({
        type: 'compile:error',
        project: projectId,
        target,
        job,
        ok: false,
        error: result.error || 'compile_failed',
      });
    }

    return {
      ok: result.ok,
      pdfUrl,
      job,
      diagnostics: result.diagnostics,
      durationMs: result.durationMs,
      error: result.error,
    };
  } catch (err) {
    broadcast({ type: 'compile:error', project: projectId, target, job: jobName, ok: false, error: err.message });
    throw err;
  } finally {
    inFlight.delete(projectId);
  }
}
