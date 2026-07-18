// POST /api/compile -- thin HTTP adapter over lib/compileRunner.js's
// performCompile() (M6: extracted so the M6 auto-recompile watcher,
// lib/autoRecompile.js, can share the exact same in-flight-tracking + WS
// broadcast + last-target-tracking implementation). Also serves compiled
// PDFs from GET /pdf/<project>/<job>.pdf and the raw compile log from
// GET /api/log?project=&job=.

import fs from 'node:fs';
import path from 'node:path';
import {
  getProjectDir,
  resolveSafePath,
  PathTraversalError,
} from '../lib/workspace.js';
import { performCompile, CompileRequestError, isValidProjectId, JOB_NAME_RE } from '../lib/compileRunner.js';

const STATUS_FOR_CODE = {
  invalid_project: 400,
  project_not_found: 404,
  invalid_target: 400,
  invalid_main: 400,
  main_not_found: 400,
  missing_path: 400,
  invalid_path: 400,
  path_not_found: 404,
  compile_in_progress: 409,
};

export default async function compileRoutes(fastify) {
  fastify.post('/api/compile', async (request, reply) => {
    const body = request.body && typeof request.body === 'object' ? request.body : {};
    try {
      return await performCompile({
        project: body.project,
        target: body.target,
        path: body.path,
        main: body.main,
        mode: body.mode,
      });
    } catch (err) {
      if (err instanceof CompileRequestError) {
        reply.code(STATUS_FOR_CODE[err.code] ?? 400);
        return { ok: false, error: err.code };
      }
      reply.code(500);
      return { ok: false, error: err.message, diagnostics: [] };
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
