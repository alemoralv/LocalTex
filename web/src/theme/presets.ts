// Theme presets (plan section 10): light, dark, sepia, solarized-light,
// solarized-dark, plus a virtual "system" option that resolves to light or
// dark via prefers-color-scheme. Every preset defines every TokenKey in
// tokens.ts (see NOTES-M5.md for how this coverage was verified).
//
// Solarized uses Ethan Schoonover's canonical palette
// (https://ethanschoonover.com/solarized/): base03/base02 (dark
// backgrounds), base01/base00 (dark-preset body text / light-preset
// secondary text), base0/base1 (dark-preset secondary / light-preset body
// text), base2/base3 (light backgrounds), plus the accent hues
// (yellow/orange/red/magenta/violet/blue/cyan/green). Only the hues this
// app actually uses (blue for accent, red/orange/green for
// error/warning/success) are pulled in; the rest of Solarized's accent
// wheel isn't needed for a 16-token UI palette.

import { deriveAccentHover } from './color';
import { TOKEN_KEYS, type TokenKey, type TokenMap } from './tokens';

export type ResolvedPresetId = 'light' | 'dark' | 'sepia' | 'solarized-light' | 'solarized-dark';
export type PresetId = ResolvedPresetId | 'system';

// Must match server/src/routes/config.js's PRESET_IDS exactly (validates
// PUT /api/config's theme.preset against the same set).
export const PRESET_IDS: PresetId[] = ['light', 'dark', 'sepia', 'solarized-light', 'solarized-dark', 'system'];

export const PRESET_LABELS: Record<PresetId, string> = {
  light: 'Light',
  dark: 'Dark',
  sepia: 'Sepia',
  'solarized-light': 'Solarized Light',
  'solarized-dark': 'Solarized Dark',
  system: 'System',
};

/** Whether a resolved preset's background is dark (drives accent-hover's
 * lighten-vs-darken direction, and can be used for any future
 * dark-vs-light-only styling decision). */
export const PRESET_IS_DARK: Record<ResolvedPresetId, boolean> = {
  light: false,
  dark: true,
  sepia: false,
  'solarized-light': false,
  'solarized-dark': true,
};

// Every field except accent-hover; accent-hover is always derived from
// accent via deriveAccentHover so a preset's "default" hover state uses the
// exact same math as a user-picked accent's hover state (see PRESETS
// below).
type BaseTokenMap = Omit<TokenMap, 'accent-hover'>;

const BASE_PRESETS: Record<ResolvedPresetId, BaseTokenMap> = {
  // The original M0 default preset — unchanged from styles/tokens.css so
  // switching to "Dark" reproduces exactly what M0-M4 already shipped.
  dark: {
    bg: '#14161a',
    surface: '#1b1e24',
    'surface-2': '#23262e',
    text: '#e6e8ec',
    muted: '#9aa1ac',
    border: '#2f333c',
    accent: '#5b8cff',
    'editor-bg': '#1e2127',
    'editor-text': '#d8dbe2',
    gutter: '#565c68',
    selection: '#3a5480',
    'pdf-bg': '#2a2d34',
    error: '#e5534b',
    warning: '#d9a441',
    success: '#4caf7d',
  },
  light: {
    bg: '#f4f5f7',
    surface: '#ffffff',
    'surface-2': '#edeff2',
    text: '#1b1e24',
    muted: '#656d7a',
    border: '#d7dbe1',
    accent: '#3b6fe0',
    'editor-bg': '#ffffff',
    'editor-text': '#1b1e24',
    gutter: '#9aa1ac',
    selection: '#cfe0ff',
    'pdf-bg': '#e7e9ed',
    error: '#c53a32',
    warning: '#a9701a',
    success: '#2f8f5b',
  },
  sepia: {
    bg: '#f4ecd8',
    surface: '#ede0c4',
    'surface-2': '#e4d3ab',
    text: '#4b3a28',
    muted: '#8a7458',
    border: '#d8c6a0',
    accent: '#a9642f',
    'editor-bg': '#f7f0de',
    'editor-text': '#4b3a28',
    gutter: '#a08a68',
    selection: '#e3c896',
    'pdf-bg': '#efe3c8',
    error: '#b23b2e',
    warning: '#9c6a13',
    success: '#4f7a3d',
  },
  // Canonical Solarized Light: base3 background, base2 highlights, base00
  // body text, base1 secondary/muted text.
  'solarized-light': {
    bg: '#fdf6e3', // base3
    surface: '#eee8d5', // base2
    'surface-2': '#e6dfc4',
    text: '#657b83', // base00
    muted: '#93a1a1', // base1
    border: '#ddd6bd',
    accent: '#268bd2', // blue
    'editor-bg': '#fdf6e3', // base3
    'editor-text': '#657b83', // base00
    gutter: '#93a1a1', // base1
    selection: '#d8e9f3',
    'pdf-bg': '#eee8d5', // base2
    error: '#dc322f', // red
    warning: '#cb4b16', // orange
    success: '#859900', // green
  },
  // Canonical Solarized Dark: base03 background, base02 highlights, base0
  // body text, base01 secondary/muted text.
  'solarized-dark': {
    bg: '#002b36', // base03
    surface: '#073642', // base02
    'surface-2': '#0a4552',
    text: '#839496', // base0
    muted: '#586e75', // base01
    border: '#0d4a58',
    accent: '#268bd2', // blue
    'editor-bg': '#002b36', // base03
    'editor-text': '#839496', // base0
    gutter: '#586e75', // base01
    selection: '#0b4a5a',
    'pdf-bg': '#073642', // base02
    error: '#dc322f', // red
    warning: '#cb4b16', // orange
    success: '#859900', // green
  },
};

/** Full token maps (all TOKEN_KEYS present), accent-hover computed from
 * each preset's own accent via the same deriveAccentHover() helper a
 * user-picked accent override uses — so a preset's default hover state and
 * a custom accent's hover state are always derived identically. */
export const PRESETS: Record<ResolvedPresetId, TokenMap> = Object.fromEntries(
  (Object.keys(BASE_PRESETS) as ResolvedPresetId[]).map((id) => {
    const base = BASE_PRESETS[id];
    const full: TokenMap = { ...base, 'accent-hover': deriveAccentHover(base.accent, PRESET_IS_DARK[id]) };
    return [id, full];
  }),
) as Record<ResolvedPresetId, TokenMap>;

/** Reads the OS/browser color-scheme preference. Defaults to 'dark' in any
 * environment without matchMedia (e.g. SSR — not used by this app, but
 * kept defensive). */
export function resolveSystemPreset(): ResolvedPresetId {
  if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
    return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
  }
  return 'dark';
}

export function resolvePresetId(preset: PresetId): ResolvedPresetId {
  return preset === 'system' ? resolveSystemPreset() : preset;
}

/** Coverage self-check (dev-time only — thrown errors here would only ever
 * fire if a preset's BASE_PRESETS entry is missing a TokenKey, which
 * TypeScript's TokenMap/BaseTokenMap types already prevent at compile time;
 * this is a belt-and-suspenders runtime assertion, see NOTES-M5.md). */
export function assertPresetCoverage(): void {
  for (const id of Object.keys(PRESETS) as ResolvedPresetId[]) {
    const map = PRESETS[id];
    for (const key of TOKEN_KEYS) {
      if (typeof map[key as TokenKey] !== 'string' || map[key as TokenKey].length === 0) {
        throw new Error(`Preset "${id}" is missing token "${key}"`);
      }
    }
  }
}
