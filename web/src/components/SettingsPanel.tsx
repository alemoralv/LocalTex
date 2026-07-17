// Theme settings slide-over (plan section 10/12, M5): preset dropdown,
// accent color picker + clear affordance, an Advanced disclosure with a
// color input per --lt-* token, and a Reset-to-preset button. Every control
// is wired straight to ThemeProvider's context — no local draft state — so
// every change is a live preview (applied to :root immediately by
// ThemeProvider's own effect) with zero extra plumbing here.

import { useEffect } from 'react';
import { useTheme } from '../theme/ThemeProvider';
import { PRESET_IDS, PRESET_LABELS, type PresetId } from '../theme/presets';
import { TOKEN_KEYS, TOKEN_LABELS, type TokenKey } from '../theme/tokens';

export interface SettingsPanelProps {
  open: boolean;
  onClose: () => void;
}

export function SettingsPanel({ open, onClose }: SettingsPanelProps) {
  const { theme, resolvedPreset, tokens, setPreset, setAccent, setOverride, resetToPreset } = useTheme();

  // Escape closes the panel, same as clicking the overlay or the × button.
  useEffect(() => {
    if (!open) return undefined;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, onClose]);

  if (!open) return null;

  const hasOverrides = Object.keys(theme.overrides).length > 0;
  const canReset = theme.accent != null || hasOverrides;

  return (
    <>
      <div className="lt-settings-overlay" onClick={onClose} />
      <div className="lt-settings-panel" role="dialog" aria-label="Theme settings">
        <div className="lt-settings__header">
          <span>Theme Settings</span>
          <button type="button" className="lt-btn lt-btn--sm" onClick={onClose} title="Close (Esc)">
            ✕
          </button>
        </div>

        <div className="lt-settings__body">
          <div className="lt-settings__section">
            <label className="lt-settings__label" htmlFor="lt-settings-preset">
              Preset
            </label>
            <select
              id="lt-settings-preset"
              className="lt-select lt-settings__select"
              value={theme.preset}
              onChange={(e) => setPreset(e.target.value as PresetId)}
            >
              {PRESET_IDS.map((id) => (
                <option key={id} value={id}>
                  {PRESET_LABELS[id]}
                  {id === 'system' ? ` (${resolvedPreset})` : ''}
                </option>
              ))}
            </select>
          </div>

          <div className="lt-settings__section">
            <label className="lt-settings__label" htmlFor="lt-settings-accent">
              Accent color
            </label>
            <div className="lt-settings__row">
              <input
                id="lt-settings-accent"
                type="color"
                className="lt-settings__color"
                value={tokens.accent}
                onChange={(e) => setAccent(e.target.value)}
                title="Accent color — overrides the preset's default accent"
              />
              <span className="lt-settings__swatchvalue">{theme.accent ?? `${tokens.accent} (preset default)`}</span>
              <button
                type="button"
                className="lt-btn lt-btn--sm"
                disabled={theme.accent == null}
                onClick={() => setAccent(null)}
                title="Clear the accent override, fall back to the preset's default"
              >
                Clear accent
              </button>
            </div>
          </div>

          <details className="lt-settings__advanced">
            <summary>Advanced: override individual tokens</summary>
            <div className="lt-settings__advancedbody">
              {TOKEN_KEYS.map((key: TokenKey) => {
                const overridden = theme.overrides[key] != null;
                return (
                  <div className="lt-settings__row lt-settings__row--token" key={key}>
                    <span className="lt-settings__tokenlabel">{TOKEN_LABELS[key]}</span>
                    <input
                      type="color"
                      className="lt-settings__color"
                      value={tokens[key]}
                      onChange={(e) => setOverride(key, e.target.value)}
                      title={`--lt-${key}`}
                    />
                    <button
                      type="button"
                      className="lt-btn lt-btn--sm"
                      disabled={!overridden}
                      onClick={() => setOverride(key, null)}
                      title="Clear this token's override"
                    >
                      ×
                    </button>
                  </div>
                );
              })}
            </div>
          </details>

          <div className="lt-settings__section lt-settings__resetrow">
            <button type="button" className="lt-btn" disabled={!canReset} onClick={resetToPreset}>
              Reset to preset
            </button>
          </div>
        </div>
      </div>
    </>
  );
}
