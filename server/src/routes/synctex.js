// GET /api/synctex/forward, POST /api/synctex/inverse — SyncTeX click-to-
// sync (plan section 9). Both endpoints are thin, path-validated wrappers
// around engine/synctex.js's native synctex.exe calls; coordinates are
// passed through unchanged in synctex's own top-down (page-top-left-
// origin) big-point space — see engine/synctex.js's header comment for the
// full convention writeup and NOTES-M4.md for the empirical proof.

import fs from 'node:fs';
import path from 'node:path';
import {
  getProjectDir,
  resolveSafePath,
  PathTraversalError,
} from '../lib/workspace.js';
import { isValidProjectId } from './chapters.js';
import { synctexForward, synctexInverse } from '../engine/synctex.js';

// Job names are always produced by compile.js's sanitizeJobName() (or the
// PS engine's identical Sanitize-JobName) — reject anything else before it
// ever reaches a path join, same guard as GET /api/log in compile.js.
const JOB_NAME_RE = /^[A-Za-z0-9_-]+$/;

function buildDirFor(projectDir) {
  return path.join(projectDir, '.localtex-build');
}

/** Validates ?project=/job= (or body.project/job), resolves the build dir
 * + PDF path, and confirms a completed compile (PDF + .synctex.gz) exists
 * for that job. Replies with the appropriate error and returns null on any
 * failure. */
function requireCompiledJob(projectId, job, reply) {
  if (!isValidProjectId(projectId)) {
    reply.code(400).send({ ok: false, error: 'invalid_project' });
    return null;
  }
  const projectDir = getProjectDir(projectId);
  if (!fs.existsSync(projectDir) || !fs.statSync(projectDir).isDirectory()) {
    reply.code(404).send({ ok: false, error: 'project_not_found' });
    return null;
  }
  if (typeof job !== 'string' || !JOB_NAME_RE.test(job)) {
    reply.code(400).send({ ok: false, error: 'invalid_job' });
    return null;
  }

  const buildDir = buildDirFor(projectDir);
  let pdfPath;
  let synctexGzPath;
  try {
    pdfPath = resolveSafePath(buildDir, `${job}.pdf`);
    synctexGzPath = resolveSafePath(buildDir, `${job}.synctex.gz`);
  } catch (err) {
    if (err instanceof PathTraversalError) {
      reply.code(400).send({ ok: false, error: 'invalid_job' });
      return null;
    }
    throw err;
  }

  // "Compile first" case (plan section 9): no completed compile for this
  // job yet, so there's nothing to sync against.
  if (!fs.existsSync(pdfPath) || !fs.existsSync(synctexGzPath)) {
    reply.code(404).send({ ok: false, error: 'no_synctex_data' });
    return null;
  }

  return { projectDir, buildDir, pdfPath };
}

/** Maps an absolute filesystem path (as returned by `synctex edit`'s
 * Input: record) back to a project-relative, forward-slash path. Returns
 * null if the path doesn't actually live inside projectDir (shouldn't
 * normally happen — synctex only points at real project sources — but
 * guarded defensively rather than ever handing an arbitrary absolute
 * filesystem path back to the frontend). Case-insensitive prefix compare,
 * matching Windows path semantics (this host only). */
function toProjectRelative(projectDir, absPath) {
  const normalizedProjectDir = path.resolve(projectDir);
  const normalizedAbs = path.resolve(absPath);
  const prefix = normalizedProjectDir.endsWith(path.sep)
    ? normalizedProjectDir
    : normalizedProjectDir + path.sep;
  if (normalizedAbs.toLowerCase() === normalizedProjectDir.toLowerCase()) return '';
  if (!normalizedAbs.toLowerCase().startsWith(prefix.toLowerCase())) return null;
  return normalizedAbs.slice(prefix.length).replace(/\\/g, '/');
}

export default async function synctexRoutes(fastify) {
  // Forward: editor position -> PDF location.
  fastify.get('/api/synctex/forward', async (request, reply) => {
    const { project, job, path: rawPath, line: rawLine, col: rawCol } = request.query || {};

    const compiled = requireCompiledJob(project, job, reply);
    if (!compiled) return;
    const { projectDir, pdfPath } = compiled;

    if (typeof rawPath !== 'string' || rawPath.length === 0) {
      return reply.code(400).send({ ok: false, error: 'missing_path' });
    }
    let absSourcePath;
    try {
      absSourcePath = resolveSafePath(projectDir, rawPath);
    } catch (err) {
      if (err instanceof PathTraversalError) {
        return reply.code(400).send({ ok: false, error: 'invalid_path' });
      }
      throw err;
    }
    if (!fs.existsSync(absSourcePath) || !fs.statSync(absSourcePath).isFile()) {
      return reply.code(404).send({ ok: false, error: 'path_not_found' });
    }

    const line = Number.parseInt(rawLine, 10);
    if (!Number.isFinite(line) || line < 1) {
      return reply.code(400).send({ ok: false, error: 'invalid_line' });
    }
    // col=0 is a valid, meaningful synctex input ("not relevant" per
    // `synctex help view`) — only fall back to 0 when the value truly
    // isn't a usable non-negative integer.
    const colParsed = Number.parseInt(rawCol, 10);
    const col = Number.isFinite(colParsed) && colParsed >= 0 ? colParsed : 0;

    const result = await synctexForward({ absSourcePath, line, col, pdfPath });
    if (!result.ok) {
      return reply.code(404).send({ ok: false, error: 'no_match' });
    }
    return {
      ok: true,
      page: result.page,
      x: result.x,
      y: result.y,
      h: result.h,
      v: result.v,
      W: result.W,
      H: result.H,
    };
  });

  // Inverse: PDF location -> editor position.
  fastify.post('/api/synctex/inverse', async (request, reply) => {
    const body = request.body && typeof request.body === 'object' ? request.body : {};
    const { project, job, page: rawPage, x: rawX, y: rawY } = body;

    const compiled = requireCompiledJob(project, job, reply);
    if (!compiled) return;
    const { projectDir, pdfPath } = compiled;

    const page = Number.parseInt(rawPage, 10);
    if (!Number.isFinite(page) || page < 1) {
      return reply.code(400).send({ ok: false, error: 'invalid_page' });
    }
    const x = Number(rawX);
    const y = Number(rawY);
    if (!Number.isFinite(x) || !Number.isFinite(y)) {
      return reply.code(400).send({ ok: false, error: 'invalid_coords' });
    }

    const result = await synctexInverse({ page, x, y, pdfPath });
    if (!result.ok) {
      return reply.code(404).send({ ok: false, error: 'no_match' });
    }

    const relFile = toProjectRelative(projectDir, result.file);
    if (relFile == null) {
      return reply.code(404).send({ ok: false, error: 'source_outside_project' });
    }

    return {
      ok: true,
      file: relFile,
      line: result.line,
      column: result.column,
    };
  });
}
