// SyncTeX API helpers + coordinate conversion utilities (M4).
//
// Coordinate spaces in play, end to end:
//  1. "synctex space" — what the backend (native synctex.exe) speaks
//     natively: origin at the page's TOP-LEFT corner, x right, y/v DOWN,
//     unit = TeX big points (bp), 1bp == 1 PDF point in magnitude. This is
//     the space every field in ForwardSyncResult/the inverse request body
//     is in. Empirically confirmed against this MiKTeX build — see
//     NOTES-M4.md for the worked forward/inverse round-trip.
//  2. "PDF space" — PDF.js's/the PDF spec's own user-space convention:
//     origin at the page's BOTTOM-LEFT corner, x right, y UP, unit = PDF
//     points. This is what `PageViewport.convertToPdfPoint`/
//     `convertToViewportPoint` consume and produce (at scale 1, i.e.
//     independent of zoom). PdfViewer's existing double-click handler
//     (M3) already produces PDF-space coordinates this way.
//  3. "viewport space" — on-screen CSS pixels at the current zoom, what
//     `PageViewport.convertToViewportPoint` produces and what the overlay
//     `<div>`s are positioned in. Requires a live pdf.js `Page`/`viewport`
//     object, so that half of the conversion stays in PdfViewer.tsx (it
//     owns those objects); this module only does the space-1<->space-2
//     (synctex <-> PDF) math, which is pure page-height arithmetic.
//
// Vertical flip: pageHeightPt is the PDF page's height in points at scale
// 1 (mediabox height / `page.getViewport({scale:1}).height`). Since both
// spaces share the same x axis and unit, only y needs flipping:
//   synctexY = pageHeightPt - pdfY   (and the inverse, symmetric)

export interface ForwardSyncRequest {
  project: string;
  job: string;
  /** Project-relative source path, e.g. "chapters/chapter3.tex". */
  path: string;
  /** 1-based source line. */
  line: number;
  /** 1-based source column, or 0 if not relevant/known. */
  col: number;
}

export interface ForwardSyncResult {
  page: number;
  /** Point coordinates (synctex space) — the exact spot under the cursor. */
  x: number;
  y: number;
  /** Enclosing box (synctex space) — h/v is the box's reference corner,
   * W/H its width/height. This is what forward-sync highlights. */
  h: number;
  v: number;
  W: number;
  H: number;
}

export interface InverseSyncRequest {
  project: string;
  job: string;
  /** 1-based page number. */
  page: number;
  /** Point coordinates in synctex space (top-down, from the page's top
   * edge) — convert from PDF-space with pdfPointToSynctexPoint() first. */
  x: number;
  y: number;
}

export interface InverseSyncResult {
  /** Project-relative source path. */
  file: string;
  /** 1-based source line. */
  line: number;
  /** 1-based column, or -1 if synctex only resolved to line-level
   * granularity (the common case for a box-level PDF click). */
  column: number;
}

export class SynctexError extends Error {
  status: number;
  code: string;
  constructor(status: number, code: string) {
    super(`synctex ${code} (HTTP ${status})`);
    this.status = status;
    this.code = code;
    this.name = 'SynctexError';
  }
}

async function synctexJsonFetch<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, init);
  if (!res.ok) {
    let code = `http_${res.status}`;
    try {
      const body = await res.json();
      if (body && typeof body.error === 'string') code = body.error;
    } catch {
      // non-JSON error body — fall back to the generic http_<status> code.
    }
    throw new SynctexError(res.status, code);
  }
  return (await res.json()) as T;
}

/** GET /api/synctex/forward — editor position -> PDF location. Throws
 * SynctexError on any non-2xx response; callers should catch it and
 * distinguish `err.code === 'no_synctex_data'` ("compile first") from
 * `err.code === 'no_match'` ("no sync point here") for the UI hint. */
export async function synctexForward(req: ForwardSyncRequest): Promise<ForwardSyncResult> {
  const params = new URLSearchParams({
    project: req.project,
    job: req.job,
    path: req.path,
    line: String(req.line),
    col: String(req.col),
  });
  const res = await synctexJsonFetch<{ ok: true } & ForwardSyncResult>(
    `/api/synctex/forward?${params.toString()}`,
  );
  return { page: res.page, x: res.x, y: res.y, h: res.h, v: res.v, W: res.W, H: res.H };
}

/** POST /api/synctex/inverse — PDF location -> editor position. Same error
 * semantics as synctexForward(). */
export async function synctexInverse(req: InverseSyncRequest): Promise<InverseSyncResult> {
  const res = await synctexJsonFetch<{ ok: true } & InverseSyncResult>('/api/synctex/inverse', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(req),
  });
  return { file: res.file, line: res.line, column: res.column };
}

/** PDF-space (bottom-left origin, y-up) -> synctex space (top-left origin,
 * y-down). Use before sending inverse-sync coordinates (PdfViewer's
 * double-click already yields PDF-space via `convertToPdfPoint`). */
export function pdfPointToSynctexPoint(
  pdfX: number,
  pdfY: number,
  pageHeightPt: number,
): { x: number; y: number } {
  return { x: pdfX, y: pageHeightPt - pdfY };
}

/** synctex space (top-left origin, y-down) -> PDF-space (bottom-left
 * origin, y-up). Use on a forward-sync result before feeding it to pdf.js's
 * `convertToViewportPoint` to get on-screen pixels. Symmetric with
 * pdfPointToSynctexPoint (same formula — the flip is its own inverse). */
export function synctexPointToPdfPoint(
  synctexX: number,
  synctexY: number,
  pageHeightPt: number,
): { x: number; y: number } {
  return { x: synctexX, y: pageHeightPt - synctexY };
}

/** Converts a forward-sync box (h/v/W/H, synctex space) to a PDF-space
 * axis-aligned rectangle, expressed as its two opposite corners so the
 * caller can feed each through `convertToViewportPoint` independently
 * (viewport conversion isn't guaranteed to preserve "top-left/bottom-right"
 * ordering under rotation, so callers should min/max the results). Per
 * `synctex help view`: h/v is the box's reference corner and H is "counted
 * from bottom to top" — i.e. the box spans vertically from (v - H) to v in
 * synctex's top-down space, and horizontally from h to (h + W). */
export function synctexBoxToPdfCorners(
  box: { h: number; v: number; W: number; H: number },
  pageHeightPt: number,
): { corner1: { x: number; y: number }; corner2: { x: number; y: number } } {
  const topDownTop = box.v - box.H;
  const topDownBottom = box.v;
  const left = box.h;
  const right = box.h + box.W;
  const corner1 = synctexPointToPdfPoint(left, topDownTop, pageHeightPt);
  const corner2 = synctexPointToPdfPoint(right, topDownBottom, pageHeightPt);
  return { corner1, corner2 };
}
