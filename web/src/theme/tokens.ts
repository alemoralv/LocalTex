// TS mirror of the --lt-* custom properties declared in styles/tokens.css.
// presets.ts and ThemeProvider.tsx use these to build/apply a full token
// map at runtime. Keep in sync by hand with:
//   - web/src/styles/tokens.css (the :root defaults / canonical variable
//     list)
//   - server/src/routes/config.js's TOKEN_KEYS (validates PUT /api/config's
//     `overrides` keys against the same set)

export const TOKEN_KEYS = [
  'bg',
  'surface',
  'surface-2',
  'text',
  'muted',
  'border',
  'accent',
  'accent-hover',
  'editor-bg',
  'editor-text',
  'gutter',
  'selection',
  'pdf-bg',
  'error',
  'warning',
  'success',
] as const;

export type TokenKey = (typeof TOKEN_KEYS)[number];

/** A full set of --lt-* values, one per TokenKey. Every preset in
 * presets.ts must define all of these (enforced by the TokenMap type and,
 * at build-verification time, by a coverage check — see NOTES-M5.md). */
export type TokenMap = Record<TokenKey, string>;

/** Human-readable labels for the Advanced disclosure in SettingsPanel. */
export const TOKEN_LABELS: Record<TokenKey, string> = {
  bg: 'Background',
  surface: 'Surface',
  'surface-2': 'Surface (raised)',
  text: 'Text',
  muted: 'Muted text',
  border: 'Border',
  accent: 'Accent',
  'accent-hover': 'Accent (hover)',
  'editor-bg': 'Editor background',
  'editor-text': 'Editor text',
  gutter: 'Editor gutter',
  selection: 'Selection',
  'pdf-bg': 'PDF pane background',
  error: 'Error',
  warning: 'Warning',
  success: 'Success',
};

export function cssVarName(key: TokenKey): string {
  return `--lt-${key}`;
}

/** Applies a full token map to :root as CSS custom properties. This is the
 * single place that ever touches document.documentElement's inline style
 * for theming — both the pre-React boot script (main.tsx) and
 * ThemeProvider's reactive updates funnel through this. */
export function applyTokens(tokens: TokenMap, root: HTMLElement = document.documentElement): void {
  for (const key of TOKEN_KEYS) {
    root.style.setProperty(cssVarName(key), tokens[key]);
  }
}
