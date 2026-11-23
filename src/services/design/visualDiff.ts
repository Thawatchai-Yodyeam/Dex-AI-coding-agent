/**
 * Pixel comparison of two screenshots taken at the same width, used by `design compare` to check how closely the
 * user's app matches a Dex Design. Pure functions on RGBA buffers so they can be tested without a canvas.
 */

/** A rectangle that differs, in CSS px of the screenshots (they are taken at device scale 1) */
export interface DiffRegion {
  x: number;
  y: number;
  width: number;
  height: number;
  /** Share of the pixels inside the rectangle that differ, 0–1 */
  mismatch: number;
}

export interface PixelDiff {
  width: number;
  height: number;
  mismatched: number;
  /** Share of all compared pixels that differ, 0–1 */
  ratio: number;
  /** Largest differing areas first */
  regions: DiffRegion[];
}

/** Grid cell used to group differing pixels into regions */
export const DIFF_CELL_PX = 24;
/** A cell counts as different when at least this share of its pixels differ (ignores stray anti-aliasing) */
const CELL_MIN_RATIO = 0.04;
export const MAX_DIFF_REGIONS = 8;
/** Largest possible YIQ delta (pixelmatch) */
const MAX_YIQ_DELTA = 35215;

/** Perceived colour difference between pixel i of a and pixel i of b, as in pixelmatch (YIQ, alpha blended on white) */
function colorDelta(a: ArrayLike<number>, b: ArrayLike<number>, i: number): number {
  const blend = (c: number, alpha: number) => 255 + (c - 255) * alpha;
  const aa = a[i + 3] / 255;
  const ba = b[i + 3] / 255;
  const r1 = blend(a[i], aa);
  const g1 = blend(a[i + 1], aa);
  const b1 = blend(a[i + 2], aa);
  const r2 = blend(b[i], ba);
  const g2 = blend(b[i + 1], ba);
  const b2 = blend(b[i + 2], ba);
  const y = (r1 - r2) * 0.29889531 + (g1 - g2) * 0.58662247 + (b1 - b2) * 0.11448223;
  const iq = (r1 - r2) * 0.59597799 - (g1 - g2) * 0.2741761 - (b1 - b2) * 0.32180189;
  const q = (r1 - r2) * 0.21147017 - (g1 - g2) * 0.52261711 + (b1 - b2) * 0.31114694;
  return 0.5053 * y * y + 0.299 * iq * iq + 0.1957 * q * q;
}

/**
 * Compares two RGBA images of the same size. `threshold` (0–1) is how different two colours must be to count:
 * 0.1 ignores the small shifts that fonts and anti-aliasing cause between renders.
 * Returns the summary and a per-pixel mask (1 = differs) for drawing.
 */
export function diffPixels(
  a: ArrayLike<number>,
  b: ArrayLike<number>,
  width: number,
  height: number,
  threshold = 0.1
): { diff: PixelDiff; mask: Uint8Array } {
  if (a.length < width * height * 4 || b.length < width * height * 4) throw new Error('Image data is smaller than width x height');
  const limit = MAX_YIQ_DELTA * threshold * threshold;
  const mask = new Uint8Array(width * height);
  const cols = Math.ceil(width / DIFF_CELL_PX);
  const rows = Math.ceil(height / DIFF_CELL_PX);
  const cellCounts = new Uint32Array(cols * rows);
  let mismatched = 0;
  for (let y = 0; y < height; y++) {
    const cellRow = Math.floor(y / DIFF_CELL_PX) * cols;
    for (let x = 0; x < width; x++) {
      const p = y * width + x;
      if (colorDelta(a, b, p * 4) > limit) {
        mask[p] = 1;
        mismatched++;
        cellCounts[cellRow + Math.floor(x / DIFF_CELL_PX)]++;
      }
    }
  }
  const total = width * height;
  return {
    diff: { width, height, mismatched, ratio: total ? mismatched / total : 0, regions: groupRegions(cellCounts, cols, rows, width, height) },
    mask,
  };
}

/** Joins neighbouring differing cells (including diagonals) into rectangles */
export function groupRegions(cellCounts: ArrayLike<number>, cols: number, rows: number, width: number, height: number): DiffRegion[] {
  // Cells on the right and bottom edges can be smaller than DIFF_CELL_PX
  const cellArea = (c: number, r: number) =>
    Math.min(DIFF_CELL_PX, width - c * DIFF_CELL_PX) * Math.min(DIFF_CELL_PX, height - r * DIFF_CELL_PX);
  const hot = new Uint8Array(cols * rows);
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const i = r * cols + c;
      if (cellCounts[i] / cellArea(c, r) >= CELL_MIN_RATIO) hot[i] = 1;
    }
  }
  const seen = new Uint8Array(cols * rows);
  const regions: (DiffRegion & { area: number })[] = [];
  for (let start = 0; start < hot.length; start++) {
    if (!hot[start] || seen[start]) continue;
    let minC = cols, minR = rows, maxC = -1, maxR = -1, count = 0;
    const stack = [start];
    seen[start] = 1;
    while (stack.length) {
      const i = stack.pop()!;
      const c = i % cols;
      const r = (i - c) / cols;
      minC = Math.min(minC, c);
      maxC = Math.max(maxC, c);
      minR = Math.min(minR, r);
      maxR = Math.max(maxR, r);
      count += cellCounts[i];
      for (let dr = -1; dr <= 1; dr++) {
        for (let dc = -1; dc <= 1; dc++) {
          const nr = r + dr;
          const nc = c + dc;
          if (nr < 0 || nc < 0 || nr >= rows || nc >= cols) continue;
          const n = nr * cols + nc;
          if (hot[n] && !seen[n]) {
            seen[n] = 1;
            stack.push(n);
          }
        }
      }
    }
    const x = minC * DIFF_CELL_PX;
    const y = minR * DIFF_CELL_PX;
    const w = Math.min(width, (maxC + 1) * DIFF_CELL_PX) - x;
    const h = Math.min(height, (maxR + 1) * DIFF_CELL_PX) - y;
    regions.push({ x, y, width: w, height: h, mismatch: Math.min(1, count / (w * h)), area: w * h });
  }
  return regions
    .sort((p, q) => q.area - p.area)
    .slice(0, MAX_DIFF_REGIONS)
    .map(({ area: _area, ...region }) => region);
}

export const percent = (ratio: number) => `${(Math.round(ratio * 1000) / 10).toFixed(1)}%`;
