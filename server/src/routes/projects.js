// GET /api/projects, POST /api/projects -- scan workspace/ and report each
// project's id, name, auto-detected main file, and on-disk path; create a
// new empty project with a starter main.tex (M6, plan section 12).

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { WORKSPACE_DIR, getProjectDir, isDotOrBuild } from '../lib/workspace.js';

const DOCUMENTCLASS_RE = /\\documentclass/;

/**
 * Auto-detect the main .tex file at the project root: a root-level .tex
 * containing \documentclass, preferring main.tex. Falls back to main.tex
 * (or the first .tex alphabetically) by filename alone if no root .tex
 * currently contains \documentclass yet (e.g. a fresh/empty scaffold) —
 * so the field is still useful before the project has real content.
 */
export function detectMainFile(projectDir) {
  let entries;
  try {
    entries = fs.readdirSync(projectDir, { withFileTypes: true });
  } catch {
    return null;
  }

  const texFiles = entries
    .filter((e) => e.isFile() && e.name.toLowerCase().endsWith('.tex'))
    .map((e) => e.name)
    .sort((a, b) => a.localeCompare(b));

  if (texFiles.length === 0) return null;

  const withDocClass = texFiles.filter((name) => {
    try {
      const content = fs.readFileSync(path.join(projectDir, name), 'utf8');
      return DOCUMENTCLASS_RE.test(content);
    } catch {
      return false;
    }
  });

  if (withDocClass.includes('main.tex')) return 'main.tex';
  if (withDocClass.length > 0) return withDocClass[0];
  if (texFiles.includes('main.tex')) return 'main.tex';
  return texFiles[0];
}

/**
 * Sanitizes an arbitrary user-supplied string (a "New project" name, or an
 * uploaded .zip's basename) into a safe workspace directory id: strips a
 * trailing .zip, lowercases, collapses any run of non [A-Za-z0-9_-]
 * characters to a single '-', trims leading/trailing '-'. Falls back to
 * 'project' if nothing safe survives (e.g. a name that's 100% punctuation).
 */
export function sanitizeProjectName(raw) {
  let base = String(raw ?? '').trim();
  base = base.replace(/\.zip$/i, '');
  base = base.replace(/[^A-Za-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '');
  if (!base) base = 'project';
  return base.toLowerCase();
}

/**
 * Appends -2, -3, ... to `base` until it names a project id that doesn't
 * exist yet in the workspace (plan section 12: "dedupe: name-2 if taken").
 * Used by the zip-upload flow (routes/upload.js), which always finds a free
 * name rather than conflicting. POST /api/projects (below) instead 409s on
 * an exact collision — a human explicitly naming a project should be told
 * "that name's taken", not silently redirected to a different one.
 */
export function dedupeProjectName(base) {
  let candidate = base;
  let n = 2;
  while (fs.existsSync(getProjectDir(candidate))) {
    candidate = `${base}-${n}`;
    n += 1;
  }
  return candidate;
}

export const STARTER_MAIN_TEX = `\\documentclass{article}

\\begin{document}

Hello, world! This is a new LocalTex project.

\\end{document}
`;

export default async function projectsRoutes(fastify) {
  fastify.get('/api/projects', async () => {
    let entries;
    try {
      entries = fs.readdirSync(WORKSPACE_DIR, { withFileTypes: true });
    } catch {
      entries = [];
    }

    return entries
      .filter((e) => e.isDirectory() && !isDotOrBuild(e.name))
      .map((e) => {
        const projectDir = getProjectDir(e.name);
        return {
          id: e.name,
          name: e.name,
          mainFile: detectMainFile(projectDir),
          path: projectDir,
        };
      })
      .sort((a, b) => a.id.localeCompare(b.id));
  });

  fastify.post('/api/projects', async (request, reply) => {
    const body = request.body && typeof request.body === 'object' ? request.body : {};
    const rawName = body.name;
    if (typeof rawName !== 'string' || rawName.trim().length === 0) {
      reply.code(400).send({ ok: false, error: 'invalid_name' });
      return;
    }

    const id = sanitizeProjectName(rawName);
    const projectDir = getProjectDir(id);
    if (fs.existsSync(projectDir)) {
      reply.code(409).send({ ok: false, error: 'project_exists' });
      return;
    }

    await fsp.mkdir(projectDir, { recursive: true });
    await fsp.writeFile(path.join(projectDir, 'main.tex'), STARTER_MAIN_TEX, 'utf8');

    reply.code(201);
    return { id, name: id, mainFile: 'main.tex', path: projectDir };
  });
}
