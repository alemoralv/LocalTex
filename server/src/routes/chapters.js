// GET /api/chapters?project=&main= -- returns the main file's chapter/
// notation/appendix \input targets (see lib/chapters.js), so the frontend
// Toolbar can decide whether the active file's "This chapter" button should
// be enabled without duplicating the \input-order regex logic client-side
// (plan section 8: "you can ... regex \input list client-side, or add a
// small server helper" -- this is that helper).

import fs from 'node:fs';
import {
  getProjectDir,
  resolveSafePath,
  PathTraversalError,
} from '../lib/workspace.js';
import { detectMainFile } from './projects.js';
import { getInputTargets } from '../lib/chapters.js';

function isValidProjectId(id) {
  return typeof id === 'string' && id.length > 0 && !id.includes('/') && !id.includes('\\') && !id.includes('..');
}

export default async function chaptersRoutes(fastify) {
  fastify.get('/api/chapters', async (request, reply) => {
    const { project, main: mainArg } = request.query || {};
    if (!isValidProjectId(project)) {
      return reply.code(400).send({ ok: false, error: 'invalid_project' });
    }
    const projectDir = getProjectDir(project);
    if (!fs.existsSync(projectDir) || !fs.statSync(projectDir).isDirectory()) {
      return reply.code(404).send({ ok: false, error: 'project_not_found' });
    }

    const main = typeof mainArg === 'string' && mainArg ? mainArg : detectMainFile(projectDir) || 'main.tex';
    let mainAbsPath;
    try {
      mainAbsPath = resolveSafePath(projectDir, main);
    } catch (err) {
      if (err instanceof PathTraversalError) {
        return reply.code(400).send({ ok: false, error: 'invalid_main' });
      }
      throw err;
    }
    if (!fs.existsSync(mainAbsPath) || !fs.statSync(mainAbsPath).isFile()) {
      return reply.code(404).send({ ok: false, error: 'main_not_found' });
    }

    const targets = getInputTargets(mainAbsPath);
    return { main: main.replace(/\\/g, '/'), targets };
  });
}

export { isValidProjectId };
