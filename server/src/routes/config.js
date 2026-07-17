// GET/PUT /api/config — reads/writes localtex.config.json at the repo root
// (c:\Users\alexm\localtex\localtex.config.json), gitignored. Holds theming
// state (plan section 10/12, M5): { theme: { preset, accent, overrides } }.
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
});

// A color value as stored in accent/overrides. The only producer today is
// <input type="color"> (always #rrggbb), but config.json is hand-editable,
// so this is intentionally a bit more permissive than a strict hex regex —
// it just guards against absurd/unsafe values (CSS-breaking characters,
// unbounded length) rather than requiring one exact color syntax.
function isValidColorValue(v) {
  return typeof v === 'string' && v.length > 0 && v.length <= 64 && !/[<>{};]/.test(v);
}

/** Validates and normalizes a candidate config body into the canonical
 * { theme: { preset, accent, overrides } } shape, or returns null if the
 * shape is invalid in any way. Never throws. */
function sanitizeConfig(input) {
  const theme = input && typeof input === 'object' ? input.theme : null;
  if (!theme || typeof theme !== 'object' || Array.isArray(theme)) return null;

  if (typeof theme.preset !== 'string' || !PRESET_IDS.includes(theme.preset)) return null;
  const preset = theme.preset;

  let accent = null;
  if (theme.accent !== null && theme.accent !== undefined) {
    if (!isValidColorValue(theme.accent)) return null;
    accent = theme.accent;
  }

  const overrides = {};
  if (theme.overrides !== undefined && theme.overrides !== null) {
    if (typeof theme.overrides !== 'object' || Array.isArray(theme.overrides)) return null;
    for (const [key, value] of Object.entries(theme.overrides)) {
      if (!TOKEN_KEYS.includes(key)) return null;
      if (!isValidColorValue(value)) return null;
      overrides[key] = value;
    }
  }

  return { theme: { preset, accent, overrides } };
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
 * doesn't exist yet. If the file exists but is malformed/fails validation,
 * the defaults are returned for this request WITHOUT touching the file on
 * disk (so a hand-edited-but-broken config isn't silently clobbered — only
 * the "file is genuinely missing" case per plan section 12/M5 gets an
 * on-disk write here). */
async function readConfig() {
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
  const sanitized = sanitizeConfig(parsed);
  return sanitized ?? DEFAULT_CONFIG;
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
    const sanitized = sanitizeConfig(request.body);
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
    return sanitized;
  });
}
