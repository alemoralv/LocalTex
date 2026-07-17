// GET /api/tree, GET/PUT /api/file — nested file tree + read/write a
// project's text files. Every path is resolved and prefix-checked against
// its project root (locked security constraint) before touching disk.

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import {
  getProjectDir,
  isDotOrBuild,
  resolveSafePath,
  PathTraversalError,
} from '../lib/workspace.js';

// Files shown in the tree. Directories are always traversed (unless
// dotfiles / .localtex-build). This keeps the tree free of OS cruft and
// build artifacts while covering everything a thesis project needs.
const ALLOWED_EXTENSIONS = new Set([
  '.tex', '.sty', '.cls', '.bib', '.bbl', '.cfg', '.clo', '.fd',
  '.png', '.jpg', '.jpeg', '.gif', '.svg', '.pdf',
  '.txt', '.md', '.json', '.yml', '.yaml',
]);

function buildTree(dir, relBase = '') {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }

  const nodes = [];
  for (const entry of entries) {
    if (isDotOrBuild(entry.name)) continue;
    const relPath = relBase ? `${relBase}/${entry.name}` : entry.name;
    const fullPath = path.join(dir, entry.name);

    if (entry.isDirectory()) {
      nodes.push({
        name: entry.name,
        path: relPath,
        type: 'dir',
        children: buildTree(fullPath, relPath),
      });
    } else if (entry.isFile()) {
      const ext = path.extname(entry.name).toLowerCase();
      if (!ALLOWED_EXTENSIONS.has(ext)) continue;
      nodes.push({ name: entry.name, path: relPath, type: 'file' });
    }
  }

  nodes.sort((a, b) => {
    if (a.type !== b.type) return a.type === 'dir' ? -1 : 1;
    return a.name.localeCompare(b.name);
  });
  return nodes;
}

/** Validates ?project= and resolves it to a directory on disk, or replies
 * with the appropriate error and returns null. */
function requireProjectDir(query, reply) {
  const projectId = query?.project;
  if (
    typeof projectId !== 'string' ||
    projectId.length === 0 ||
    projectId.includes('/') ||
    projectId.includes('\\') ||
    projectId.includes('..')
  ) {
    reply.code(400).send({ ok: false, error: 'invalid_project' });
    return null;
  }
  const projectDir = getProjectDir(projectId);
  if (!fs.existsSync(projectDir) || !fs.statSync(projectDir).isDirectory()) {
    reply.code(404).send({ ok: false, error: 'project_not_found' });
    return null;
  }
  return projectDir;
}

/** Resolves ?path= against projectDir, replying with 400 on traversal. */
function requireSafePath(projectDir, query, reply) {
  const relPath = query?.path;
  if (typeof relPath !== 'string' || relPath.length === 0) {
    reply.code(400).send({ ok: false, error: 'missing_path' });
    return null;
  }
  try {
    return resolveSafePath(projectDir, relPath);
  } catch (err) {
    if (err instanceof PathTraversalError) {
      reply.code(400).send({ ok: false, error: 'invalid_path' });
      return null;
    }
    throw err;
  }
}

export default async function filesRoutes(fastify) {
  fastify.get('/api/tree', async (request, reply) => {
    const projectDir = requireProjectDir(request.query, reply);
    if (!projectDir) return;
    return buildTree(projectDir);
  });

  fastify.get('/api/file', async (request, reply) => {
    const projectDir = requireProjectDir(request.query, reply);
    if (!projectDir) return;
    const targetPath = requireSafePath(projectDir, request.query, reply);
    if (!targetPath) return;

    let stat;
    try {
      stat = await fsp.stat(targetPath);
    } catch {
      reply.code(404).send({ ok: false, error: 'not_found' });
      return;
    }
    if (!stat.isFile()) {
      reply.code(404).send({ ok: false, error: 'not_found' });
      return;
    }

    const content = await fsp.readFile(targetPath, 'utf8');
    return { content };
  });

  fastify.put('/api/file', async (request, reply) => {
    const projectDir = requireProjectDir(request.query, reply);
    if (!projectDir) return;
    const targetPath = requireSafePath(projectDir, request.query, reply);
    if (!targetPath) return;

    const body = request.body;
    const content = body && typeof body === 'object' ? body.content : undefined;
    if (typeof content !== 'string') {
      reply.code(400).send({ ok: false, error: 'missing_content' });
      return;
    }

    await fsp.mkdir(path.dirname(targetPath), { recursive: true });
    await fsp.writeFile(targetPath, content, 'utf8');
    return { ok: true };
  });
}
