// POST /api/compile -- runs the compile engine (whole | file | chapter
// target), returns { ok, pdfUrl, job, diagnostics }. Also serves the
// resulting PDFs from GET /pdf/<project>/<job>.pdf, the raw compile log from
// GET /api/log?project=&job=, and broadcasts compile lifecycle events over
// the /ws hub.

import fs from 'node:fs';
import path from 'node:path';
import {
  getProjectDir,
  resolveSafePath,
  PathTraversalError,
} from '../lib/workspace.js';
import { detectMainFile } from './projects.js';
import { runCompile } from '../engine/compile.js';
import { broadcast } from '../lib/wsHub.js';

const VALID_TARGETS = new Set(['whole', 'file', 'chapter']);

// Job names are always produced by sanitizeJobName() below (or the PS
// engine's own Sanitize-JobName, which uses the identical pattern), so a
// well-formed job name only ever contains these characters. Reject anything
// else outright before it ever reaches resolveSafePath/path.join.
const JOB_NAME_RE = /^[A-Za-z0-9_-]+$/;

// One compile at a time per project (plan section 6/7): a second request
// for a project that's already compiling is rejected outright rather than
// queued, so the caller gets an immediate, unambiguous signal.
const inFlight = new Set();

function sanitizeJobName(name) {
  return String(name).replace(/[^A-Za-z0-9_-]/g, '_');
}

function defaultJobName(target, main, fragRel) {
  if (target === 'whole') {
    return sanitizeJobName(path.basename(main, path.extname(main)));
  }
  const base = sanitizeJobName(path.basename(fragRel, path.extname(fragRel)));
  return `${target}_${base}`;
}

function isValidProjectId(id) {
  return typeof id === 'string' && id.length > 0 && !id.includes('/') && !id.includes('\\') && !id.includes('..');
}

export default async function compileRoutes(fastify) {
  fastify.post('/api/compile', async (request, reply) => {
    const body = request.body && typeof request.body === 'object' ? request.body : {};
    const projectId = body.project;
    const target = body.target;
    const rawPath = body.path;
    const mainArg = body.main;
    const mode = body.mode === 'quick' ? 'quick' : 'full';

    if (!isValidProjectId(projectId)) {
      return reply.code(400).send({ ok: false, error: 'invalid_project' });
    }
    const projectDir = getProjectDir(projectId);
    if (!fs.existsSync(projectDir) || !fs.statSync(projectDir).isDirectory()) {
      return reply.code(404).send({ ok: false, error: 'project_not_found' });
    }

    if (!VALID_TARGETS.has(target)) {
      return reply.code(400).send({ ok: false, error: 'invalid_target' });
    }

    const main = typeof mainArg === 'string' && mainArg ? mainArg : detectMainFile(projectDir) || 'main.tex';
    try {
      resolveSafePath(projectDir, main);
    } catch (err) {
      if (err instanceof PathTraversalError) {
        return reply.code(400).send({ ok: false, error: 'invalid_main' });
      }
      throw err;
    }
    if (!fs.existsSync(path.join(projectDir, main))) {
      return reply.code(400).send({ ok: false, error: 'main_not_found' });
    }

    let fragRel = null;
    if (target !== 'whole') {
      if (typeof rawPath !== 'string' || rawPath.length === 0) {
        return reply.code(400).send({ ok: false, error: 'missing_path' });
      }
      let resolved;
      try {
        resolved = resolveSafePath(projectDir, rawPath);
      } catch (err) {
        if (err instanceof PathTraversalError) {
          return reply.code(400).send({ ok: false, error: 'invalid_path' });
        }
        throw err;
      }
      if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) {
        return reply.code(404).send({ ok: false, error: 'path_not_found' });
      }
      fragRel = rawPath.replace(/\\/g, '/');
    }

    if (inFlight.has(projectId)) {
      return reply.code(409).send({ ok: false, error: 'compile_in_progress' });
    }
    inFlight.add(projectId);

    const jobName = defaultJobName(target, main, fragRel || main);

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
      reply.code(500);
      return { ok: false, error: err.message, job: jobName, diagnostics: [] };
    } finally {
      inFlight.delete(projectId);
    }
  });

  // Serves a compiled PDF straight out of the project's .localtex-build
  // dir. Path-checked with the same resolveSafePath guard used everywhere
  // else, scoped to the build dir rather than the project root.
  fastify.get('/pdf/:project/:file', async (request, reply) => {
    const { project, file } = request.params;
    if (!isValidProjectId(project)) {
      return reply.code(400).send({ ok: false, error: 'invalid_project' });
    }
    if (typeof file !== 'string' || !file.toLowerCase().endsWith('.pdf')) {
      return reply.code(404).send({ ok: false, error: 'not_found' });
    }

    const buildDir = path.join(getProjectDir(project), '.localtex-build');
    let pdfPath;
    try {
      pdfPath = resolveSafePath(buildDir, file);
    } catch (err) {
      if (err instanceof PathTraversalError) {
        return reply.code(400).send({ ok: false, error: 'invalid_path' });
      }
      throw err;
    }

    if (!fs.existsSync(pdfPath) || !fs.statSync(pdfPath).isFile()) {
      return reply.code(404).send({ ok: false, error: 'not_found' });
    }

    reply.type('application/pdf');
    return reply.send(fs.createReadStream(pdfPath));
  });

  // GET /api/log?project=&job= -- returns the raw pdflatex .log text for a
  // completed job, for the M3 LogPanel's "Raw log" tab. Same path-checked
  // pattern as GET /pdf/:project/:file, scoped to the build dir.
  fastify.get('/api/log', async (request, reply) => {
    const { project, job } = request.query || {};
    if (!isValidProjectId(project)) {
      return reply.code(400).send({ ok: false, error: 'invalid_project' });
    }
    if (typeof job !== 'string' || !JOB_NAME_RE.test(job)) {
      return reply.code(400).send({ ok: false, error: 'invalid_job' });
    }

    const buildDir = path.join(getProjectDir(project), '.localtex-build');
    let logPath;
    try {
      logPath = resolveSafePath(buildDir, `${job}.log`);
    } catch (err) {
      if (err instanceof PathTraversalError) {
        return reply.code(400).send({ ok: false, error: 'invalid_path' });
      }
      throw err;
    }

    if (!fs.existsSync(logPath) || !fs.statSync(logPath).isFile()) {
      return reply.code(404).send({ ok: false, error: 'not_found' });
    }

    const text = await fs.promises.readFile(logPath, 'utf8');
    reply.type('text/plain; charset=utf-8');
    return text;
  });
}
