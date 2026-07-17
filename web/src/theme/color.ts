// Small, dependency-free HSL color-manipulation helpers. Used to derive
// --lt-accent-hover from a user-picked --lt-accent (plan section 10: "an
// accent color picker; sets --lt-accent and derives --lt-accent-hover
// (programmatic darken/lighten)"). No color library is pulled in — this is
// ~40 lines of standard hex<->RGB<->HSL math.

/** Normalizes #rgb / #rgba / #rrggbb / #rrggbbaa to a lowercase "rrggbb"
 * string (alpha, if present, is dropped — lightness math operates on RGB
 * only). Returns null for anything that isn't a parseable hex color, so
 * callers can degrade gracefully instead of throwing on an unusual
 * user-supplied value (e.g. a CSS keyword typed into an Advanced override
 * field by hand-editing localtex.config.json). */
function normalizeHex(hex: string): string | null {
  if (typeof hex !== 'string') return null;
  let h = hex.trim();
  if (!h.startsWith('#')) return null;
  h = h.slice(1);
  if (h.length === 3 || h.length === 4) {
    h = h
      .slice(0, 3)
      .split('')
      .map((c) => c + c)
      .join('');
  } else if (h.length === 8) {
    h = h.slice(0, 6);
  }
  if (h.length !== 6 || !/^[0-9a-fA-F]{6}$/.test(h)) return null;
  return h.toLowerCase();
}

export function isValidHexColor(value: string): boolean {
  return normalizeHex(value) !== null;
}

function hexToRgb(hex: string): [number, number, number] | null {
  const h = normalizeHex(hex);
  if (!h) return null;
  return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16)];
}

function clampByte(v: number): number {
  return Math.max(0, Math.min(255, Math.round(v)));
}

function rgbToHex(r: number, g: number, b: number): string {
  return `#${[r, g, b].map((v) => clampByte(v).toString(16).padStart(2, '0')).join('')}`;
}

function rgbToHsl(r: number, g: number, b: number): [number, number, number] {
  const rn = r / 255;
  const gn = g / 255;
  const bn = b / 255;
  const max = Math.max(rn, gn, bn);
  const min = Math.min(rn, gn, bn);
  let h = 0;
  let s = 0;
  const l = (max + min) / 2;
  if (max !== min) {
    const d = max - min;
    s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
    switch (max) {
      case rn:
        h = (gn - bn) / d + (gn < bn ? 6 : 0);
        break;
      case gn:
        h = (bn - rn) / d + 2;
        break;
      default:
        h = (rn - gn) / d + 4;
        break;
    }
    h /= 6;
  }
  return [h * 360, s * 100, l * 100];
}

function hue2rgb(p: number, q: number, t: number): number {
  let tt = t;
  if (tt < 0) tt += 1;
  if (tt > 1) tt -= 1;
  if (tt < 1 / 6) return p + (q - p) * 6 * tt;
  if (tt < 1 / 2) return q;
  if (tt < 2 / 3) return p + (q - p) * (2 / 3 - tt) * 6;
  return p;
}

function hslToRgb(h: number, s: number, l: number): [number, number, number] {
  const hn = h / 360;
  const sn = s / 100;
  const ln = l / 100;
  if (sn === 0) {
    const v = ln * 255;
    return [v, v, v];
  }
  const q = ln < 0.5 ? ln * (1 + sn) : ln + sn - ln * sn;
  const p = 2 * ln - q;
  return [255 * hue2rgb(p, q, hn + 1 / 3), 255 * hue2rgb(p, q, hn), 255 * hue2rgb(p, q, hn - 1 / 3)];
}

/** Shifts a hex color's HSL lightness by `deltaPercent` (positive =
 * lighter, negative = darker), clamped to [0, 100]. Returns the input
 * unchanged if it isn't a parseable hex color (graceful degradation, per
 * NOTES-M4.md's note that arbitrary user-supplied color strings should
 * never crash the theming layer). */
export function adjustLightness(hex: string, deltaPercent: number): string {
  const rgb = hexToRgb(hex);
  if (!rgb) return hex;
  const [h, s, l] = rgbToHsl(...rgb);
  const newL = Math.max(0, Math.min(100, l + deltaPercent));
  const [r, g, b] = hslToRgb(h, s, newL);
  return rgbToHex(r, g, b);
}

const ACCENT_HOVER_DELTA = 12;

/** Derives --lt-accent-hover from a user- or preset-picked --lt-accent:
 * lighten ~12% on a dark preset, darken ~12% on a light preset (plan
 * section 10). */
export function deriveAccentHover(accentHex: string, isDark: boolean): string {
  return adjustLightness(accentHex, isDark ? ACCENT_HOVER_DELTA : -ACCENT_HOVER_DELTA);
}
