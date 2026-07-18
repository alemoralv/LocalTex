// GET/PUT /api/config — reads/writes localtex.config.json at the repo root
// (c:\Users\alexm\localtex\localtex.config.json), gitignored. Holds theming
// state (plan section 10/12, M5): { theme: { preset, accent, overrides } }.
//
// M6 (plan section 11/12) adds a second, independent top-level sibling key:
// `autoRecompile: { [projectId]: boolean }` — the per-project auto-recompile
// toggle. PUT now MERGES at the top-level-key granularity: a body containing
// only `{ theme }` (what ThemeProvider.tsx already sends) leaves any
// persisted `autoRecompile` untouched, and a body containing only
// `{ autoRecompile }` (the Toolbar's new toggle) leaves `theme` untouched.
// This is the exact extension NOTES-M5.md flagged as required — the old
// sanitizeConfig reconstructed a fresh `{ theme }` object from whatever the
// PUT body contained and would have silently dropped any other top-level
// key on every write.
//
// Written atomically (write to a tmp file in the same directory, then
// rename over the target) so a crash mid-write never leaves a truncated/
// corrupt config.json — the rename is effectively atomic on both NTFS and
// POSIX filesystems.
//
// TOKEN_KEYS/PRESET_IDS below are a plain-JS mirror of
// web/src/theme/tokens.ts's TOKEN_KEYS and presets.ts's PRESET_IDS. They
// can't be imported directly (this is a Node ESM server, the frontend is
// TypeScript compiled separately by Vite) — keep both lists in sync by hand
// if the token/preset set ever changes.

import fsp from 'node:fs/promises';
import path from 'node:path';
import { ROOT_DIR } from '../lib/workspace.js';
import { reconcileAutoRecompile } from '../lib/autoRecompile.js';

export const CONFIG_PATH = path.join(ROOT_DIR, 'localtex.config.json');

// Must match web/src/theme/tokens.ts's TOKEN_KEYS exactly (order doesn't
// matter here, only membership).
const TOKEN_KEYS = [
  'bg', 'surface', 'surface-2', 'text', 'muted', 'border',
  'accent', 'accent-hover', 'editor-bg', 'editor-text', 'gutter',
  'selection', 'pdf-bg', 'error', 'warning', 'success',
];

// Must match web/src/theme/presets.ts's PRESET_IDS exactly.
const PRESET_IDS = ['light', 'dark', 'sepia', 'solarized-light', 'solarized-dark', 'system'];

export const DEFAULT_CONFIG = Object.freeze({
  theme: Object.freeze({ preset: 'dark', accent: null, overrides: Object.freeze({}) }),
  autoRecompile: Object.freeze({}),
});

// A color value as stored in accent/overrides. The only producer today is
// <input type="color"> (always #rrggbb), but config.json is hand-editable,
// so this is intentionally a bit more permissive than a strict hex regex —
// it just guards against absurd/unsafe values (CSS-breaking characters,
// unbounded length) rather than requiring one exact color syntax.
function isValidColorValue(v) {
  return typeof v === 'string' && v.length > 0 && v.length <= 64 && !/[<>{};]/.test(v);
}

/** Validates and normalizes a candidate `theme` object into
 * { preset, accent, overrides }, or returns null if invalid in any way. */
function sanitizeThemeInput(themeInput) {
  if (!themeInput || typeof themeInput !== 'object' || Array.isArray(themeInput)) return null;
  if (typeof themeInput.preset !== 'string' || !PRESET_IDS.includes(themeInput.preset)) return null;
  const preset = themeInput.preset;

  let accent = null;
  if (themeInput.accent !== null && themeInput.accent !== undefined) {
    if (!isValidColorValue(themeInput.accent)) return null;
    accent = themeInput.accent;
  }

  const overrides = {};
  if (themeInput.overrides !== undefined && themeInput.overrides !== null) {
    if (typeof themeInput.overrides !== 'object' || Array.isArray(themeInput.overrides)) return null;
    for (const [key, value] of Object.entries(themeInput.overrides)) {
      if (!TOKEN_KEYS.includes(key)) return null;
      if (!isValidColorValue(value)) return null;
      overrides[key] = value;
    }
  }

  return { preset, accent, overrides };
}

// A project id as used as an autoRecompile map key — same shape workspace
// project ids already take (see routes/projects.js's sanitizeProjectName
// output): non-empty, no path separators, no '..'. Deliberately does NOT
// require the project to currently exist on disk — a stale toggle for a
// since-deleted project is inert (lib/autoRecompile.js's startWatching()
// skips watching a missing directory), not harmful, so there's no need to
// reject it here.
function isValidProjectIdKey(key) {
  return typeof key === 'string' && key.length > 0 && !/[\\/]/.test(key) && !key.includes('..');
}

/** Validates and normalizes a candidate `autoRecompile` object into a
 * { [projectId]: boolean } map, or returns null if invalid in any way. */
function sanitizeAutoRecompileInput(input) {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) return null;
  const result = {};
  for (const [key, value] of Object.entries(input)) {
    if (!isValidProjectIdKey(key)) return null;
    if (typeof value !== 'boolean') return null;
    result[key] = value;
  }
  return result;
}

/** Merges a candidate PUT body over `existing` (the currently-persisted,
 * already-sanitized config): each top-level key present in `input` is
 * independently validated and replaces its slice; any top-level key NOT
 * present in `input` is carried forward unchanged from `existing`. Returns
 * null if a key that IS present fails validation — an invalid `theme` fails
 * the whole PUT even if `autoRecompile` in the same body was fine, so a
 * caller never ends up with a half-applied write. */
function sanitizeConfig(input, existing) {
  const base = existing ?? DEFAULT_CONFIG;
  const result = { theme: base.theme, autoRecompile: base.autoRecompile };
  if (!input || typeof input !== 'object') return result;

  if (Object.prototype.hasOwnProperty.call(input, 'theme')) {
    const theme = sanitizeThemeInput(input.theme);
    if (!theme) return null;
    result.theme = theme;
  }
  if (Object.prototype.hasOwnProperty.call(input, 'autoRecompile')) {
    const autoRecompile = sanitizeAutoRecompileInput(input.autoRecompile);
    if (!autoRecompile) return null;
    result.autoRecompile = autoRecompile;
  }
  return result;
}

async function writeConfigAtomic(config) {
  await fsp.mkdir(path.dirname(CONFIG_PATH), { recursive: true });
  const tmpPath = path.join(
    path.dirname(CONFIG_PATH),
    `.${path.basename(CONFIG_PATH)}.tmp-${process.pid}-${Date.now()}`,
  );
  await fsp.writeFile(tmpPath, `${JSON.stringify(config, null, 2)}\n`, 'utf8');
  await fsp.rename(tmpPath, CONFIG_PATH);
}

/** Reads localtex.config.json, creating it with DEFAULT_CONFIG if it
 * doesn't exist yet. If the file exists but is malformed/fails validation
 * (in EITHER top-level key — a full-document validation, since there's
 * nothing to merge against on a read), DEFAULT_CONFIG is returned for this
 * request WITHOUT touching the file on disk (so a hand-edited-but-broken
 * config isn't silently clobbered — only the "file is genuinely missing"
 * case gets an on-disk write here). */
export async function readConfig() {
  let raw;
  try {
    raw = await fsp.readFile(CONFIG_PATH, 'utf8');
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      await writeConfigAtomic(DEFAULT_CONFIG);
      return DEFAULT_CONFIG;
    }
    throw err;
  }

  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return DEFAULT_CONFIG;
  }

  const hasTheme = parsed && typeof parsed === 'object' && 'theme' in parsed;
  const hasAutoRecompile = parsed && typeof parsed === 'object' && 'autoRecompile' in parsed;
  const theme = hasTheme ? sanitizeThemeInput(parsed.theme) : DEFAULT_CONFIG.theme;
  const autoRecompile = hasAutoRecompile
    ? sanitizeAutoRecompileInput(parsed.autoRecompile)
    : DEFAULT_CONFIG.autoRecompile;

  if (theme === null || autoRecompile === null) return DEFAULT_CONFIG;
  return { theme, autoRecompile };
}

export default async function configRoutes(fastify) {
  fastify.get('/api/config', async (request, reply) => {
    try {
      return await readConfig();
    } catch (err) {
      request.log.error(err);
      reply.code(500).send({ ok: false, error: 'config_read_failed' });
    }
  });

  fastify.put('/api/config', async (request, reply) => {
    let existing;
    try {
      existing = await readConfig();
    } catch (err) {
      request.log.error(err);
      reply.code(500).send({ ok: false, error: 'config_read_failed' });
      return;
    }

    const sanitized = sanitizeConfig(request.body, existing);
    if (!sanitized) {
      reply.code(400).send({ ok: false, error: 'invalid_config' });
      return;
    }
    try {
      await writeConfigAtomic(sanitized);
    } catch (err) {
      request.log.error(err);
      reply.code(500).send({ ok: false, error: 'config_write_failed' });
      return;
    }

    // React to the new autoRecompile map: start/stop chokidar watchers so
    // the toggle takes effect immediately, without a server restart.
    reconcileAutoRecompile(sanitized.autoRecompile).catch((err) => {
      request.log.error(err);
    });

    return sanitized;
  });
}
