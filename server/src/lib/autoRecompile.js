// M6: optional per-project auto-recompile (plan section 11/12), OFF by
// default. When enabled for a project (localtex.config.json's
// `autoRecompile[projectId] === true`), a chokidar watcher observes that
// project's tree (ignoring dotfiles and .localtex-build); on any add/
// change/unlink, after a 1.5s debounce, it replays the LAST compile target
// recorded for that project (server/src/lib/compileRunner.js's
// getLastTarget/performCompile) and lets the existing WS
// compile:start/done/error broadcast drive the frontend exactly like a
// manual compile. If nothing has been compiled yet for that project, the
// debounce fires, finds no last target, and no-ops (per the plan: "if none,
// skip").
//
// Guard against stampedes: performCompile()'s own `inFlight` tracker (the
// same one POST /api/compile uses, via lib/compileRunner.js's isCompiling())
// is checked before starting a new run; if a compile for the project is
// already in progress -- manual OR auto-triggered -- at most ONE more
// recompile is queued (a boolean/Set-membership flag, not a counter), so a
// burst of file-save events collapses to a single extra run instead of
// stacking up.

import chokidar from 'chokidar';
import path from 'node:path';
import fs from 'node:fs';
import { getProjectDir, isDotOrBuild } from './workspace.js';
import { performCompile, isCompiling, getLastTarget, CompileRequestError } from './compileRunner.js';

const DEBOUNCE_MS = 1500;

const watchers = new Map(); // projectId -> chokidar FSWatcher
const debounceTimers = new Map(); // projectId -> Timeout
const pendingRecompile = new Set(); // projectId with exactly one queued recompile

/** True for anything under a dotfile/.localtex-build path segment
 * (matches the same rule /api/tree and the workspace helpers use elsewhere
 * -- reusing isDotOrBuild keeps "what's hidden from the app" consistent).
 * The project root itself is never ignored. */
function isIgnoredPath(filePath, projectDir) {
  const rel = path.relative(projectDir, filePath);
  if (rel === '') return false;
  if (rel.startsWith('..')) return true; // outside the project root entirely
  return rel.split(/[\\/]/).some((seg) => seg && isDotOrBuild(seg));
}

async function runAutoRecompile(projectId) {
  const last = getLastTarget(projectId);
  if (!last) return; // nothing compiled yet for this project -- skip, per plan

  if (isCompiling(projectId)) {
    pendingRecompile.add(projectId);
    return;
  }

  try {
    await performCompile({ project: projectId, ...last, recordLastTarget: false });
  } catch (err) {
    if (!(err instanceof CompileRequestError)) {
      // Unexpected engine-level throw: performCompile already broadcast a
      // compile:error WS event for it. Nothing else to surface here --
      // this runs with no HTTP caller to report back to.
    }
    // CompileRequestError (e.g. a benign race where the compiled fragment
    // was deleted between the debounce firing and the run starting) is
    // swallowed too -- the next real file change will naturally retry.
  }

  if (pendingRecompile.delete(projectId)) {
    // Exactly one more change arrived while this run was in flight --
    // replay once more. Bounded because pendingRecompile is Set membership,
    // not a counter: a burst during THIS replay collapses to the same
    // single extra run again.
    runAutoRecompile(projectId);
  }
}

function scheduleRecompile(projectId) {
  const existing = debounceTimers.get(projectId);
  if (existing) clearTimeout(existing);
  debounceTimers.set(
    projectId,
    setTimeout(() => {
      debounceTimers.delete(projectId);
      runAutoRecompile(projectId);
    }, DEBOUNCE_MS),
  );
}

export function isWatching(projectId) {
  return watchers.has(projectId);
}

export function startWatching(projectId) {
  if (watchers.has(projectId)) return;
  const projectDir = getProjectDir(projectId);
  if (!fs.existsSync(projectDir)) return; // config references a project that no longer exists -- inert, not an error

  const watcher = chokidar.watch(projectDir, {
    ignoreInitial: true,
    ignored: (filePath) => isIgnoredPath(filePath, projectDir),
    persistent: true,
  });
  const onChange = () => scheduleRecompile(projectId);
  watcher.on('add', onChange);
  watcher.on('change', onChange);
  watcher.on('unlink', onChange);
  watchers.set(projectId, watcher);
}

export async function stopWatching(projectId) {
  const watcher = watchers.get(projectId);
  if (!watcher) return;
  watchers.delete(projectId);

  const timer = debounceTimers.get(projectId);
  if (timer) {
    clearTimeout(timer);
    debounceTimers.delete(projectId);
  }
  pendingRecompile.delete(projectId);

  await watcher.close();
}

/**
 * Reconciles the live watcher set against a { [projectId]: boolean } map --
 * starts watching newly-enabled projects, stops watching newly-disabled
 * ones. Called once at server boot (from the persisted config) and again
 * every time PUT /api/config writes a new autoRecompile map.
 */
export async function reconcileAutoRecompile(autoRecompileMap) {
  const desired = new Set(
    Object.entries(autoRecompileMap || {})
      .filter(([, enabled]) => enabled === true)
      .map(([projectId]) => projectId),
  );

  for (const projectId of desired) {
    if (!watchers.has(projectId)) startWatching(projectId);
  }
  for (const projectId of [...watchers.keys()]) {
    if (!desired.has(projectId)) await stopWatching(projectId);
  }
}
