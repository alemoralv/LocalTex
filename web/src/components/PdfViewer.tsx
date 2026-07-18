// Right pane: PDF.js viewer with lazy per-page canvas rendering, page nav,
// zoom/fit-width, and a per-page overlay used for SyncTeX (M4) highlight
// boxes. `onPdfDoubleClick` is the inverse-sync hook: it receives the
// clicked page number, the click position converted from viewport (CSS
// pixel) space into PDF-point space (bottom-left origin, y-up — the PDF
// spec's own convention), and that page's height in PDF points (needed by
// the caller to further convert into synctex's top-down space via
// lib/synctex.ts's pdfPointToSynctexPoint — see that module's header for
// the full coordinate writeup).
//
// 154-page documents must not freeze the UI: pages are not all rendered to
// canvas up front. Every page gets a correctly-sized placeholder (assuming a
// uniform page size, taken from page 1) as soon as the document loads, so
// scrollbar geometry is correct immediately; an IntersectionObserver then
// renders each page's canvas lazily, only once it scrolls near the
// viewport.

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import * as pdfjsLib from 'pdfjs-dist';
import type { PDFDocumentProxy } from 'pdfjs-dist';
// Vite ?url import: emits the worker as a separate asset and gives us its
// built URL (works identically in `vite dev` and `vite build`).
import pdfWorkerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import { synctexBoxToPdfCorners } from '../lib/synctex';

pdfjsLib.GlobalWorkerOptions.workerSrc = pdfWorkerUrl;

/** Forward-sync target (editor -> PDF): the synctex-space box (h/v/W/H,
 * top-down big points — synctex's native convention, straight from
 * GET /api/synctex/forward's response) to scroll to and flash. `nonce`
 * must change on every trigger (e.g. `Date.now()`) so re-triggering the
 * same location still re-flashes even though page/h/v/W/H are identical to
 * the previous target. */
export interface HighlightTarget {
  page: number;
  h: number;
  v: number;
  W: number;
  H: number;
  nonce: number;
}

export interface PdfViewerProps {
  /** URL of the compiled PDF (e.g. `/pdf/thesis/main.pdf`), or null if
   * nothing has been compiled yet. */
  pdfUrl: string | null;
  /** Bumped by the caller every time a fresh PDF should be re-fetched and
   * re-rendered even if `pdfUrl` is byte-identical to its previous value
   * (repeated compiles of the same target reuse the same job/URL) — e.g. on
   * every WS `compile:done`. Scroll position is preserved across a reload
   * triggered this way. */
  reloadToken: number;
  /** Called on a double-click inside a page's overlay with the 1-based page
   * number, the click position in PDF-point space (viewport→PDF space, via
   * PDF.js's `PageViewport.convertToPdfPoint`), and that page's height in
   * PDF points (for the caller's synctex-space conversion). */
  onPdfDoubleClick: (page: number, x: number, y: number, pageHeightPt: number) => void;
  /** Forward-sync target to scroll to + flash a highlight box for, or null
   * to show nothing. Auto-clears itself ~2s after being set (internally),
   * so the caller doesn't need to null it back out. */
  highlightTarget: HighlightTarget | null;
  /** Post-v1 fix: App.tsx drives this pane's width via the editor/PDF
   * splitter (inline style overrides the CSS fallback width). */
  style?: React.CSSProperties;
}

const HIGHLIGHT_DURATION_MS = 2000;

const MIN_SCALE = 0.25;
const MAX_SCALE = 4;
const SCALE_STEP = 0.15;
const PAGE_GAP_PX = 16;
const PAGE_PAD_PX = 16;

function clamp(v: number, lo: number, hi: number) {
  return Math.min(hi, Math.max(lo, v));
}

export function PdfViewer({ pdfUrl, reloadToken, onPdfDoubleClick, highlightTarget, style }: PdfViewerProps) {
  const [numPages, setNumPages] = useState(0);
  const [pageBaseSize, setPageBaseSize] = useState<{ width: number; height: number } | null>(null);
  const [scale, setScale] = useState(1);
  // Post-v1 fix: tracks whether the last explicit zoom action was "Fit
  // width", so dragging a pane splitter (which changes this container's
  // width) can re-run the same fit computation instead of leaving the PDF
  // rendered at a now-stale scale. Cleared by any manual zoom in/out so it
  // never fights a deliberately-chosen zoom level.
  const [fitMode, setFitMode] = useState(false);
  const [currentPage, setCurrentPage] = useState(1);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [highlightRect, setHighlightRect] = useState<{
    page: number;
    left: number;
    top: number;
    width: number;
    height: number;
    nonce: number;
  } | null>(null);

  const containerRef = useRef<HTMLDivElement | null>(null);
  const pdfDocRef = useRef<PDFDocumentProxy | null>(null);
  const pageWrapperRefs = useRef<(HTMLDivElement | null)[]>([]);
  const canvasRefs = useRef<(HTMLCanvasElement | null)[]>([]);
  const renderedAtScale = useRef<Map<number, number>>(new Map());
  const renderingPages = useRef<Set<number>>(new Set());
  const scrollRaf = useRef<number | null>(null);
  const highlightTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // --- Load the document whenever pdfUrl or reloadToken changes ----------
  useEffect(() => {
    if (!pdfUrl) {
      pdfDocRef.current?.destroy();
      pdfDocRef.current = null;
      setNumPages(0);
      setPageBaseSize(null);
      setError(null);
      return;
    }

    let cancelled = false;
    const savedScrollTop = containerRef.current?.scrollTop ?? 0;
    setLoading(true);
    setError(null);

    // Cache-bust: pdfUrl is deterministic per (target, path), so repeated
    // compiles reuse the same URL. Append reloadToken so the browser/pdf.js
    // always fetches the freshly-written bytes instead of a cached copy.
    const sep = pdfUrl.includes('?') ? '&' : '?';
    const fetchUrl = `${pdfUrl}${sep}v=${reloadToken}`;

    const loadingTask = pdfjsLib.getDocument(fetchUrl);
    loadingTask.promise
      .then(async (doc) => {
        if (cancelled) {
          doc.destroy();
          return;
        }
        pdfDocRef.current?.destroy();
        pdfDocRef.current = doc;
        pageWrapperRefs.current = [];
        canvasRefs.current = [];
        renderedAtScale.current.clear();
        renderingPages.current.clear();

        const page1 = await doc.getPage(1);
        if (cancelled) return;
        const vp1 = page1.getViewport({ scale: 1 });
        setPageBaseSize({ width: vp1.width, height: vp1.height });
        setNumPages(doc.numPages);
        setLoading(false);

        // Restore scroll position after the placeholder layout paints.
        requestAnimationFrame(() => {
          if (containerRef.current) containerRef.current.scrollTop = savedScrollTop;
        });
      })
      .catch((err) => {
        if (cancelled) return;
        setError(err instanceof Error ? err.message : String(err));
        setLoading(false);
      });

    return () => {
      cancelled = true;
    };
    // reloadToken deliberately included so an identical pdfUrl still
    // triggers a reload after a recompile.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pdfUrl, reloadToken]);

  useEffect(
    () => () => {
      pdfDocRef.current?.destroy();
    },
    [],
  );

  const pageWidthPx = pageBaseSize ? pageBaseSize.width * scale : 0;
  const pageHeightPx = pageBaseSize ? pageBaseSize.height * scale : 0;
  const pageStridePx = pageHeightPx + PAGE_GAP_PX;

  const renderPage = useCallback(
    async (pageNum: number) => {
      const doc = pdfDocRef.current;
      if (!doc) return;
      if (renderingPages.current.has(pageNum)) return;
      if (renderedAtScale.current.get(pageNum) === scale) return;
      const canvas = canvasRefs.current[pageNum - 1];
      if (!canvas) return;

      renderingPages.current.add(pageNum);
      try {
        const page = await doc.getPage(pageNum);
        const viewport = page.getViewport({ scale });
        const dpr = window.devicePixelRatio || 1;
        canvas.width = Math.max(1, Math.floor(viewport.width * dpr));
        canvas.height = Math.max(1, Math.floor(viewport.height * dpr));
        canvas.style.width = `${Math.floor(viewport.width)}px`;
        canvas.style.height = `${Math.floor(viewport.height)}px`;
        const ctx = canvas.getContext('2d');
        if (!ctx) return;
        const transform = dpr !== 1 ? [dpr, 0, 0, dpr, 0, 0] : undefined;
        await page.render({ canvasContext: ctx, viewport, transform }).promise;
        renderedAtScale.current.set(pageNum, scale);
      } catch {
        // Render can legitimately fail/cancel on rapid scroll or a
        // superseded document load; the observer will retry on next
        // intersection if the page is still unrendered at the live scale.
      } finally {
        renderingPages.current.delete(pageNum);
      }
    },
    [scale],
  );

  // --- Lazy rendering via IntersectionObserver ----------------------------
  useEffect(() => {
    const root = containerRef.current;
    if (!root || numPages === 0) return;
    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (!entry.isIntersecting) continue;
          const pageNum = Number((entry.target as HTMLElement).dataset.page);
          if (pageNum) void renderPage(pageNum);
        }
      },
      { root, rootMargin: '800px 0px', threshold: 0.01 },
    );
    for (const el of pageWrapperRefs.current) {
      if (el) observer.observe(el);
    }
    return () => observer.disconnect();
    // Recreated on scale change so already-visible pages that were rendered
    // at the previous scale get re-observed and re-rendered immediately.
  }, [numPages, scale, renderPage]);

  // --- Current-page tracking on scroll (cheap, rAF-throttled) -------------
  const handleScroll = useCallback(() => {
    if (scrollRaf.current != null) return;
    scrollRaf.current = requestAnimationFrame(() => {
      scrollRaf.current = null;
      const el = containerRef.current;
      if (!el || pageStridePx <= 0) return;
      const idx = Math.round(el.scrollTop / pageStridePx);
      setCurrentPage(clamp(idx + 1, 1, Math.max(1, numPages)));
    });
  }, [pageStridePx, numPages]);

  useEffect(
    () => () => {
      if (scrollRaf.current != null) cancelAnimationFrame(scrollRaf.current);
    },
    [],
  );

  const goToPage = useCallback(
    (n: number) => {
      const el = containerRef.current;
      if (!el) return;
      const target = clamp(n, 1, Math.max(1, numPages));
      el.scrollTop = (target - 1) * pageStridePx;
      setCurrentPage(target);
    },
    [numPages, pageStridePx],
  );

  const zoomIn = useCallback(() => {
    setFitMode(false);
    setScale((s) => clamp(Math.round((s + SCALE_STEP) * 100) / 100, MIN_SCALE, MAX_SCALE));
  }, []);
  const zoomOut = useCallback(() => {
    setFitMode(false);
    setScale((s) => clamp(Math.round((s - SCALE_STEP) * 100) / 100, MIN_SCALE, MAX_SCALE));
  }, []);
  const fitWidth = useCallback(() => {
    const el = containerRef.current;
    if (!el || !pageBaseSize) return;
    const available = el.clientWidth - PAGE_PAD_PX * 2 - 4;
    setScale(clamp(available / pageBaseSize.width, MIN_SCALE, MAX_SCALE));
    setFitMode(true);
  }, [pageBaseSize]);

  // Post-v1 fix: while in "Fit width" mode, re-run the fit computation on
  // any window resize -- including the synthetic `resize` event App.tsx
  // dispatches after a splitter drag ends (the pane's actual DOM width has
  // already changed live during the drag via CSS, but the *scale* used to
  // rasterize each page's canvas only re-derives from the container's
  // current clientWidth when this fires; without it, a pane resized while
  // in fit-width mode would leave the PDF rendered at a now-stale scale).
  // A plain manual zoom (zoomIn/zoomOut) clears fitMode above, so this never
  // fights a deliberately chosen zoom level.
  useEffect(() => {
    if (!fitMode) return;
    const onResize = () => fitWidth();
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, [fitMode, fitWidth]);

  const handleDoubleClick = useCallback(
    async (pageNum: number, e: React.MouseEvent<HTMLDivElement>) => {
      const doc = pdfDocRef.current;
      if (!doc) return;
      const rect = e.currentTarget.getBoundingClientRect();
      const x = e.clientX - rect.left;
      const y = e.clientY - rect.top;
      try {
        const page = await doc.getPage(pageNum);
        const viewport = page.getViewport({ scale });
        const [pdfX, pdfY] = viewport.convertToPdfPoint(x, y);
        // Unscaled (scale:1) height == PDF points, needed by the caller to
        // convert pdfY into synctex's top-down space.
        const pageHeightPt = page.getViewport({ scale: 1 }).height;
        onPdfDoubleClick(pageNum, pdfX, pdfY, pageHeightPt);
      } catch {
        // Ignore — nothing sensible to surface for a failed coordinate map.
      }
    },
    [scale, onPdfDoubleClick],
  );

  // --- Forward-sync highlight: scroll to the target page and compute the
  // on-screen (viewport CSS-pixel) rect for the synctex-space box, then
  // auto-clear it after HIGHLIGHT_DURATION_MS. Re-runs on every new
  // `highlightTarget` (App.tsx bumps `nonce` on each trigger so an
  // identical location still re-flashes). ---------------------------------
  useEffect(() => {
    if (highlightTimerRef.current != null) {
      clearTimeout(highlightTimerRef.current);
      highlightTimerRef.current = null;
    }
    if (!highlightTarget) {
      setHighlightRect(null);
      return;
    }

    let cancelled = false;
    const doc = pdfDocRef.current;
    if (!doc) return;

    (async () => {
      try {
        const page = await doc.getPage(highlightTarget.page);
        if (cancelled) return;
        // Pages are assumed uniform height (same assumption pageBaseSize
        // relies on elsewhere in this component) — use this page's own
        // unscaled height directly since we already have the Page object.
        const pageHeightPt = page.getViewport({ scale: 1 }).height;
        const viewport = page.getViewport({ scale });
        const { corner1, corner2 } = synctexBoxToPdfCorners(highlightTarget, pageHeightPt);
        const [vx1, vy1] = viewport.convertToViewportPoint(corner1.x, corner1.y);
        const [vx2, vy2] = viewport.convertToViewportPoint(corner2.x, corner2.y);
        if (cancelled) return;
        setHighlightRect({
          page: highlightTarget.page,
          left: Math.min(vx1, vx2),
          top: Math.min(vy1, vy2),
          width: Math.abs(vx2 - vx1),
          height: Math.abs(vy2 - vy1),
          nonce: highlightTarget.nonce,
        });
        goToPage(highlightTarget.page);
        highlightTimerRef.current = setTimeout(() => {
          setHighlightRect(null);
        }, HIGHLIGHT_DURATION_MS);
      } catch {
        // Ignore — nothing sensible to surface for a failed coordinate map.
      }
    })();

    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [highlightTarget, scale]);

  useEffect(
    () => () => {
      if (highlightTimerRef.current != null) clearTimeout(highlightTimerRef.current);
    },
    [],
  );

  const pages = useMemo(() => Array.from({ length: numPages }, (_, i) => i + 1), [numPages]);

  return (
    <div className="lt-pane lt-pdf" style={style}>
      <div className="lt-pane__header lt-pdf__header">
        <span>PDF Preview</span>
        <div className="lt-pdf__controls">
          <button type="button" className="lt-btn lt-btn--sm" onClick={() => goToPage(currentPage - 1)} disabled={!numPages || currentPage <= 1}>
            ‹
          </button>
          <span className="lt-pdf__pagenum">
            {numPages ? currentPage : 0} / {numPages}
          </span>
          <button type="button" className="lt-btn lt-btn--sm" onClick={() => goToPage(currentPage + 1)} disabled={!numPages || currentPage >= numPages}>
            ›
          </button>
          <span className="lt-pdf__divider" />
          <button type="button" className="lt-btn lt-btn--sm" onClick={zoomOut} disabled={!numPages}>
            −
          </button>
          <span className="lt-pdf__pagenum">{Math.round(scale * 100)}%</span>
          <button type="button" className="lt-btn lt-btn--sm" onClick={zoomIn} disabled={!numPages}>
            +
          </button>
          <button type="button" className="lt-btn lt-btn--sm" onClick={fitWidth} disabled={!numPages}>
            Fit width
          </button>
        </div>
      </div>
      {!pdfUrl ? (
        <div className="lt-pane__placeholder">Nothing compiled yet. Use a render button above.</div>
      ) : error ? (
        <div className="lt-pane__placeholder">Failed to load PDF: {error}</div>
      ) : (
        <div className="lt-pdf__scroll" ref={containerRef} onScroll={handleScroll}>
          {loading && numPages === 0 ? <div className="lt-pane__placeholder">Loading PDF…</div> : null}
          <div
            className="lt-pdf__pages"
            style={{ padding: `${PAGE_PAD_PX}px`, gap: `${PAGE_GAP_PX}px` }}
          >
            {pages.map((pageNum) => (
              <div
                key={pageNum}
                ref={(el) => {
                  pageWrapperRefs.current[pageNum - 1] = el;
                }}
                data-page={pageNum}
                className="lt-pdf-page"
                style={{ width: pageWidthPx, height: pageHeightPx }}
              >
                <canvas
                  ref={(el) => {
                    canvasRefs.current[pageNum - 1] = el;
                  }}
                  className="lt-pdf-page__canvas"
                />
                <div
                  className="lt-pdf-page__overlay"
                  onDoubleClick={(e) => void handleDoubleClick(pageNum, e)}
                >
                  {highlightRect && highlightRect.page === pageNum ? (
                    <div
                      key={highlightRect.nonce}
                      className="lt-pdf-page__highlight"
                      style={{
                        left: highlightRect.left,
                        top: highlightRect.top,
                        width: Math.max(highlightRect.width, 2),
                        height: Math.max(highlightRect.height, 2),
                      }}
                    />
                  ) : null}
                </div>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
