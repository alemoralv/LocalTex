// GET /api/projects — scan workspace/ and report each project's id, name,
// auto-detected main file, and on-disk path.

import fs from 'node:fs';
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
}
