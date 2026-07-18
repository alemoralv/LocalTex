// Workspace model — shared helpers for the M1 file APIs.
//
// Projects live under server/workspace/<projectId>/ (gitignored). On
// startup, if server/workspace/thesis is missing, it is seeded by copying
// the repo's localtex/thesis/ scaffold into it (recursive).

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename); // server/src/lib

export const SERVER_DIR = path.resolve(__dirname, '..', '..'); // server/
export const ROOT_DIR = path.resolve(SERVER_DIR, '..'); // localtex/
export const WORKSPACE_DIR = path.join(SERVER_DIR, 'workspace');
export const THESIS_SEED_DIR = path.join(ROOT_DIR, 'thesis');

/**
 * First-run seed: copies localtex/thesis into server/workspace/thesis if
 * the latter doesn't exist yet. Safe to call on every startup.
 */
export async function ensureWorkspaceSeeded() {
  await fsp.mkdir(WORKSPACE_DIR, { recursive: true });
  const thesisTarget = path.join(WORKSPACE_DIR, 'thesis');
  if (fs.existsSync(thesisTarget)) return;

  if (fs.existsSync(THESIS_SEED_DIR)) {
    await fsp.cp(THESIS_SEED_DIR, thesisTarget, { recursive: true });
  } else {
    // No seed scaffold present (unexpected outside dev) — still create an
    // empty project dir so the app has something to show.
    await fsp.mkdir(thesisTarget, { recursive: true });
  }
}

export function getProjectDir(projectId) {
  return path.join(WORKSPACE_DIR, projectId);
}

export function isDotOrBuild(name) {
  return name.startsWith('.') || name === '.localtex-build';
}

export class PathTraversalError extends Error {}

/**
 * Resolves relPath against projectDir and guarantees the result stays
 * inside projectDir (locked security constraint — plan section 2/7).
 * Throws PathTraversalError otherwise. Caller is responsible for mapping
 * that to an HTTP 400.
 */
export function resolveSafePath(projectDir, relPath) {
  const normalizedRel = String(relPath ?? '').replace(/\\/g, '/');
  const resolved = path.resolve(projectDir, normalizedRel);
  const projectDirWithSep = projectDir.endsWith(path.sep) ? projectDir : projectDir + path.sep;
  if (resolved !== projectDir && !resolved.startsWith(projectDirWithSep)) {
    throw new PathTraversalError(`Path escapes project root: ${relPath}`);
  }
  return resolved;
}
