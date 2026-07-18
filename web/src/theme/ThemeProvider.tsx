// Theme state: React context + provider (plan section 10/12, M5).
//
// Boot sequence (instant paint, no flash of the wrong theme):
//   1. `bootTheme()` is called from main.tsx BEFORE React ever renders. It
//      reads localStorage synchronously and applies the resulting tokens to
//      :root right away, so the very first paint already has the user's
//      last-known theme.
//   2. <ThemeProvider> mounts, re-derives the same localStorage-backed
//      state (cheap, idempotent — same tokens get re-applied), then fires
//      GET /api/config and reconciles: the server's persisted config is
//      authoritative once it lands (it's the thing that survives a
//      different browser/profile or a manually-edited localtex.config.json
//      — localStorage is purely a same-browser fast path).
//
// On every user-driven change (setPreset/setAccent/setOverride/
// resetToPreset): tokens are applied to :root immediately (live preview),
// localStorage is updated synchronously, and PUT /api/config is scheduled
// after a short debounce (color inputs fire continuously while dragging —
// we don't want to write to disk on every intermediate value).

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { fetchConfig, saveConfig, type AppConfig } from '../lib/api';
import { deriveAccentHover, isValidHexColor } from './color';
import {
  PRESET_IDS,
  PRESET_IS_DARK,
  PRESETS,
  resolvePresetId,
  type PresetId,
  type ResolvedPresetId,
} from './presets';
import { applyTokens, TOKEN_KEYS, type TokenKey, type TokenMap } from './tokens';

export interface ThemeConfig {
  preset: PresetId;
  accent: string | null;
  overrides: Partial<Record<TokenKey, string>>;
}

export const DEFAULT_THEME: ThemeConfig = { preset: 'dark', accent: null, overrides: {} };

const STORAGE_KEY = 'localtex.theme';
const PUT_DEBOUNCE_MS = 500;

/** Narrows an arbitrary value (server JSON, localStorage JSON, or
 * hand-edited config) into a well-formed ThemeConfig, falling back to
 * DEFAULT_THEME field-by-field on anything unexpected. Accepts either the
 * full `{ theme: {...} }` API/config-file shape or a bare theme object
 * (what localStorage stores) — `theme` in the former, `input` itself in the
 * latter. */
function sanitizeThemeConfig(input: unknown): ThemeConfig {
  if (!input || typeof input !== 'object') return DEFAULT_THEME;
  const candidate = (input as { theme?: unknown }).theme ?? input;
  if (!candidate || typeof candidate !== 'object') return DEFAULT_THEME;
  const c = candidate as Record<string, unknown>;

  const preset = typeof c.preset === 'string' && (PRESET_IDS as string[]).includes(c.preset)
    ? (c.preset as PresetId)
    : DEFAULT_THEME.preset;

  const accent = typeof c.accent === 'string' && isValidHexColor(c.accent) ? c.accent : null;

  const overrides: Partial<Record<TokenKey, string>> = {};
  if (c.overrides && typeof c.overrides === 'object') {
    const rawOverrides = c.overrides as Record<string, unknown>;
    for (const key of TOKEN_KEYS) {
      const v = rawOverrides[key];
      if (typeof v === 'string' && v.length > 0) overrides[key] = v;
    }
  }

  return { preset, accent, overrides };
}

function loadStoredTheme(): ThemeConfig {
  if (typeof window === 'undefined') return DEFAULT_THEME;
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return DEFAULT_THEME;
    return sanitizeThemeConfig(JSON.parse(raw));
  } catch {
    return DEFAULT_THEME;
  }
}

function saveStoredTheme(theme: ThemeConfig): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(theme));
  } catch {
    // localStorage can throw (private-browsing quota, etc.) — theming still
    // works for this session, it just won't survive a reload from cache.
  }
}

/** Precedence (plan section 10/12): preset < accent < overrides. Start from
 * the resolved preset's full token map, let a chosen accent override
 * accent/accent-hover, then let per-token Advanced overrides win over
 * everything (including a token as specific as accent-hover itself). */
export function computeEffectiveTokens(theme: ThemeConfig): {
  tokens: TokenMap;
  resolvedPreset: ResolvedPresetId;
} {
  const resolvedPreset = resolvePresetId(theme.preset);
  const isDark = PRESET_IS_DARK[resolvedPreset];
  const tokens: TokenMap = { ...PRESETS[resolvedPreset] };

  if (theme.accent && isValidHexColor(theme.accent)) {
    tokens.accent = theme.accent;
    tokens['accent-hover'] = deriveAccentHover(theme.accent, isDark);
  }

  for (const key of TOKEN_KEYS) {
    const override = theme.overrides[key];
    if (override) tokens[key] = override;
  }

  return { tokens, resolvedPreset };
}

/** Called once from main.tsx, synchronously, before React renders anything
 * — applies the localStorage-backed theme to :root immediately so the
 * first paint already shows the user's last theme (no flash of the
 * hardcoded tokens.css default before ThemeProvider's own effects run). */
export function bootTheme(): ThemeConfig {
  const theme = loadStoredTheme();
  applyTokens(computeEffectiveTokens(theme).tokens);
  return theme;
}

interface ThemeContextValue {
  theme: ThemeConfig;
  resolvedPreset: ResolvedPresetId;
  tokens: TokenMap;
  /** True once the boot-time GET /api/config has resolved (success or
   * failure) — SettingsPanel can use this to avoid showing a flash of
   * "unsynced" state, though it's not required for basic operation. */
  configSynced: boolean;
  setPreset: (preset: PresetId) => void;
  setAccent: (accent: string | null) => void;
  setOverride: (key: TokenKey, value: string | null) => void;
  resetToPreset: () => void;
}

const ThemeContext = createContext<ThemeContextValue | null>(null);

export function useTheme(): ThemeContextValue {
  const ctx = useContext(ThemeContext);
  if (!ctx) throw new Error('useTheme() must be called inside <ThemeProvider>');
  return ctx;
}

export function ThemeProvider({ children }: { children: ReactNode }) {
  const [theme, setThemeState] = useState<ThemeConfig>(() => loadStoredTheme());
  const [configSynced, setConfigSynced] = useState(false);

  // When true, the *next* persist-effect run saves to localStorage but does
  // NOT schedule a PUT /api/config — covers (a) the initial mount (nothing
  // changed yet, no need to write back what we just read) and (b) the
  // instant right after adopting the server's GET /api/config response
  // (writing that exact value straight back would be a redundant round
  // trip). Any subsequent user-driven change always has this false by the
  // time it runs (reset to false at the end of every persist-effect run).
  const suppressPutRef = useRef(true);
  const putTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const { tokens, resolvedPreset } = useMemo(() => computeEffectiveTokens(theme), [theme]);

  // Apply to :root whenever the effective tokens change.
  useEffect(() => {
    applyTokens(tokens);
  }, [tokens]);

  // Live system-preference listener: only matters while theme.preset is
  // literally 'system' — re-resolves and re-applies on every OS light/dark
  // flip without requiring the user to touch the settings panel.
  useEffect(() => {
    if (theme.preset !== 'system') return undefined;
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return undefined;
    const mq = window.matchMedia('(prefers-color-scheme: dark)');
    const handler = () => {
      applyTokens(computeEffectiveTokens(theme).tokens);
    };
    mq.addEventListener('change', handler);
    return () => mq.removeEventListener('change', handler);
  }, [theme]);

  // Persist: localStorage synchronously on every change; PUT /api/config
  // debounced (and skipped once per suppressPutRef, see above).
  useEffect(() => {
    saveStoredTheme(theme);
    const suppress = suppressPutRef.current;
    suppressPutRef.current = false;
    if (suppress) return undefined;

    if (putTimerRef.current) clearTimeout(putTimerRef.current);
    putTimerRef.current = setTimeout(() => {
      // Partial<AppConfig>: the server merges this in over whatever
      // `autoRecompile` is already persisted (server/src/routes/config.js),
      // so ThemeProvider never needs to know that key exists.
      const payload: Partial<AppConfig> = {
        theme: { preset: theme.preset, accent: theme.accent, overrides: theme.overrides as Record<string, string> },
      };
      saveConfig(payload).catch(() => {
        // Offline-tolerant: localStorage already holds the latest value;
        // a failed PUT just means it isn't on disk yet. No UI error surface
        // per plan section 11 (offline-first is a first-class case).
      });
    }, PUT_DEBOUNCE_MS);
    return () => {
      if (putTimerRef.current) clearTimeout(putTimerRef.current);
    };
  }, [theme]);

  // Boot-time reconciliation: GET /api/config once on mount. The server's
  // persisted config is authoritative once available; localStorage was only
  // ever the pre-network fast path for the very first paint.
  useEffect(() => {
    let cancelled = false;
    fetchConfig()
      .then((cfg) => {
        if (cancelled) return;
        suppressPutRef.current = true;
        setThemeState(sanitizeThemeConfig(cfg));
      })
      .catch(() => {
        // Server unreachable (or genuinely offline per plan section 11) —
        // keep the localStorage-derived theme, no crash, no error banner.
      })
      .finally(() => {
        if (!cancelled) setConfigSynced(true);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const setPreset = useCallback((preset: PresetId) => {
    setThemeState((t) => ({ ...t, preset }));
  }, []);

  const setAccent = useCallback((accent: string | null) => {
    setThemeState((t) => ({ ...t, accent: accent && isValidHexColor(accent) ? accent : null }));
  }, []);

  const setOverride = useCallback((key: TokenKey, value: string | null) => {
    setThemeState((t) => {
      const overrides = { ...t.overrides };
      if (value == null || value.length === 0) delete overrides[key];
      else overrides[key] = value;
      return { ...t, overrides };
    });
  }, []);

  const resetToPreset = useCallback(() => {
    setThemeState((t) => ({ ...t, accent: null, overrides: {} }));
  }, []);

  const value = useMemo<ThemeContextValue>(
    () => ({ theme, resolvedPreset, tokens, configSynced, setPreset, setAccent, setOverride, resetToPreset }),
    [theme, resolvedPreset, tokens, configSynced, setPreset, setAccent, setOverride, resetToPreset],
  );

  return <ThemeContext.Provider value={value}>{children}</ThemeContext.Provider>;
}
