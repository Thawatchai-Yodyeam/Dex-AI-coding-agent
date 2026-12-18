/**
 * Visual regression check: `browser baseline` captures a page before a change and `browser visual_check` captures it
 * again afterwards and compares the two pixel by pixel, so the agent sees what its change did to the page, including
 * what it did not mean to change. Captures are taken at a fixed device size with animations stopped, and parts of the
 * page that change by themselves (found by capturing the baseline twice) are ignored.
 */
import { capturePage, evaluate, paneDriver, type BrowserDriver, type PageCapture } from '../browser/actions';
import { DESIGN_DEVICES, type DesignDevice } from './canvas';
import { cropRgba, decodePng, drawComparison, type DecodedImage } from './compare';
import { DIFF_CELL_PX, diffPixels, groupRegions, type PixelDiff } from './visualDiff';

export const VISUAL_ACTIONS = ['baseline', 'visual_check'] as const;
export type VisualAction = (typeof VISUAL_ACTIONS)[number];
export const isVisualAction = (action: string): action is VisualAction => (VISUAL_ACTIONS as readonly string[]).includes(action);

/** Baselines kept in memory; the oldest is dropped first */
export const MAX_BASELINES = 12;
export const MAX_MASKS = 20;
const MAX_SELECTOR_CHARS = 200;

export interface Baseline {
  /** The name given, or `url @ device` */
  key: string;
  url: string;
  device: DesignDevice;
  fullPage: boolean;
  mask: string[];
  capture: PageCapture;
  /** Grid cells (DIFF_CELL_PX) that changed between two captures of the unchanged page, 1 = ignore */
  unstable: Uint8Array;
  unstableCols: number;
  takenAt: number;
}

/** What the page script reports about the masks */
export interface MaskReport {
  masked: number;
  missing: string[];
  invalid: string[];
}

/** Decoding and drawing need a canvas, so tests pass their own */
export interface ImageOps {
  decode(base64: string): Promise<DecodedImage>;
  draw(before: ImageBitmap, after: ImageBitmap, diff: PixelDiff, mask: Uint8Array, labels: [string, string]): Promise<string>;
}

// Looked up on each call rather than at load, so a test that mocks compare.ts without these still loads this module
const canvasOps: ImageOps = {
  decode: (base64) => decodePng(base64),
  draw: (before, after, diff, mask, labels) => drawComparison(before, after, diff, mask, labels),
};

export const baselineKey = (name: string | undefined, url: string, device: DesignDevice) => name?.trim() || `${url} @ ${device}`;

/** Checks the `mask` argument: CSS selectors whose elements are covered with a grey box in every capture */
export function parseMask(raw: unknown): string[] | { error: string } {
  if (raw == null || raw === '') return [];
  const list = typeof raw === 'string' ? [raw] : Array.isArray(raw) ? raw : null;
  if (!list || list.some((s) => typeof s !== 'string')) return { error: 'mask must be a list of CSS selectors, e.g. ["#clock", ".ad"]' };
  const selectors = (list as string[]).map((s) => s.trim()).filter(Boolean);
  if (selectors.length > MAX_MASKS) return { error: `mask takes at most ${MAX_MASKS} selectors` };
  if (selectors.some((s) => s.length > MAX_SELECTOR_CHARS)) return { error: `Each mask selector must be under ${MAX_SELECTOR_CHARS} characters` };
  return [...new Set(selectors)];
}

/**
 * Page script run just before each capture: stops CSS animations, transitions, Web Animations and videos, hides the
 * text caret, waits for web fonts, and covers the masked elements with solid boxes. Returns a MaskReport as JSON.
 */
export function stabilizeScript(mask: readonly string[]): string {
  return `(async () => {
  if (!document.getElementById('__dex_visual_style')) {
    const style = document.createElement('style');
    style.id = '__dex_visual_style';
    style.textContent = '*, *::before, *::after { animation: none !important; transition: none !important; caret-color: transparent !important; scroll-behavior: auto !important; }';
    (document.head || document.documentElement).appendChild(style);
  }
  for (const a of document.getAnimations ? document.getAnimations() : []) { try { a.finish(); } catch { try { a.pause(); } catch {} } }
  for (const v of document.querySelectorAll('video')) { try { v.pause(); v.currentTime = 0; } catch {} }
  if (document.fonts && document.fonts.ready) await Promise.race([document.fonts.ready, new Promise((r) => setTimeout(r, 5000))]);
  window.scrollTo(0, 0);
  document.querySelectorAll('[data-dex-mask]').forEach((el) => el.remove());
  const missing = [], invalid = [];
  let masked = 0;
  for (const selector of ${JSON.stringify(mask)}) {
    let found;
    try { found = document.querySelectorAll(selector); } catch { invalid.push(selector); continue; }
    if (!found.length) { missing.push(selector); continue; }
    for (const el of found) {
      const r = el.getBoundingClientRect();
      if (!r.width || !r.height) continue;
      const fixed = getComputedStyle(el).position === 'fixed';
      const box = document.createElement('div');
      box.setAttribute('data-dex-mask', '');
      box.style.cssText = 'position:' + (fixed ? 'fixed' : 'absolute') + ';left:' + (r.left + (fixed ? 0 : scrollX)) + 'px;top:' +
        (r.top + (fixed ? 0 : scrollY)) + 'px;width:' + r.width + 'px;height:' + r.height +
        'px;background:#9ca3af;z-index:2147483647;pointer-events:none;margin:0;border:0;padding:0';
      document.documentElement.appendChild(box);
      masked++;
    }
  }
  await new Promise((resolve) => setTimeout(resolve, 80));
  return JSON.stringify({ masked, missing, invalid });
})()`;
}

/** Removes the style tag and mask overlays that stabilizeScript placed on the live page */
export const CLEANUP_SCRIPT = `(() => {
  const style = document.getElementById('__dex_visual_style');
  if (style) style.remove();
  document.querySelectorAll('[data-dex-mask]').forEach((el) => el.remove());
  return true;
})()`;

/** Marks the DIFF_CELL_PX grid cells that hold at least one differing pixel */
export function changedCells(mask: ArrayLike<number>, width: number, height: number): Uint8Array {
  const cols = Math.ceil(width / DIFF_CELL_PX);
  const cells = new Uint8Array(cols * Math.ceil(height / DIFF_CELL_PX));
  for (let y = 0; y < height; y++) {
    const row = Math.floor(y / DIFF_CELL_PX) * cols;
    for (let x = 0; x < width; x++) if (mask[y * width + x]) cells[row + Math.floor(x / DIFF_CELL_PX)] = 1;
  }
  return cells;
}

/**
 * Drops the differences inside unstable cells (a grid `unstableCols` wide, from the baseline) and groups the rest
 * into regions again. `ignored` is how many unstable cells fall inside the compared area.
 */
export function ignoreCells(
  mask: Uint8Array,
  width: number,
  height: number,
  unstable: Uint8Array,
  unstableCols: number
): { diff: PixelDiff; mask: Uint8Array; ignored: number } {
  const cols = Math.ceil(width / DIFF_CELL_PX);
  const rows = Math.ceil(height / DIFF_CELL_PX);
  const unstableRows = unstableCols ? Math.floor(unstable.length / unstableCols) : 0;
  const skip = (c: number, r: number) => c < unstableCols && r < unstableRows && unstable[r * unstableCols + c] === 1;
  let ignored = 0;
  for (let r = 0; r < rows; r++) for (let c = 0; c < cols; c++) if (skip(c, r)) ignored++;

  const kept = new Uint8Array(mask.length);
  const counts = new Uint32Array(cols * rows);
  let mismatched = 0;
  for (let y = 0; y < height; y++) {
    const r = Math.floor(y / DIFF_CELL_PX);
    for (let x = 0; x < width; x++) {
      const p = y * width + x;
      const c = Math.floor(x / DIFF_CELL_PX);
      if (!mask[p] || skip(c, r)) continue;
      kept[p] = 1;
      mismatched++;
      counts[r * cols + c]++;
    }
  }
  const total = width * height;
  return {
    diff: { width, height, mismatched, ratio: total ? mismatched / total : 0, regions: groupRegions(counts, cols, rows, width, height) },
    mask: kept,
    ignored,
  };
}

/** In-memory baselines per workspace, newest last; they are gone when Dex closes */
class BaselineStore {
  private items = new Map<string, Baseline>();

  private id = (scope: string, key: string) => `${scope}\n${key}`;

  save(scope: string, baseline: Baseline) {
    const id = this.id(scope, baseline.key);
    this.items.delete(id);
    this.items.set(id, baseline);
    while (this.items.size > MAX_BASELINES) this.items.delete(this.items.keys().next().value!);
  }

  list(scope: string): Baseline[] {
    return [...this.items.entries()].filter(([id]) => id.startsWith(`${scope}\n`)).map(([, b]) => b);
  }

  /** By name, else by url (and device), else the only baseline there is */
  find(scope: string, query: { name?: string; url?: string; device?: DesignDevice }): Baseline | { error: string } {
    const all = this.list(scope);
    const known = () =>
      all.length ? ` Baselines: ${all.map((b) => `"${b.key}"`).join(', ')}.` : ' There are no baselines yet: call baseline first.';
    const name = query.name?.trim();
    if (name) return this.items.get(this.id(scope, name)) ?? { error: `No baseline named "${name}".${known()}` };
    if (query.url) {
      const matches = all.filter((b) => (b.url === query.url || b.capture.url === query.url) && (!query.device || b.device === query.device));
      if (matches.length === 1) return matches[0];
      if (matches.length > 1) return { error: `Several baselines are for ${query.url}; pass name or device.${known()}` };
      return { error: `No baseline for ${query.url}${query.device ? ` on ${query.device}` : ''}.${known()}` };
    }
    if (all.length === 1) return all[0];
    return { error: `visual_check needs name or url.${known()}` };
  }

  clear() {
    this.items.clear();
  }
}

export const baselines = new BaselineStore();

/** Lays the page out at the device size at scale 1 (comparable pixel by pixel), and restores the pane afterwards */
async function atDevice<T>(driver: BrowserDriver, device: DesignDevice, run: (viewport: { width: number; height: number }) => Promise<T>): Promise<T> {
  const viewport = DESIGN_DEVICES[device];
  await driver.show?.();
  await driver.setEmulation?.({ ...viewport, deviceScaleFactor: 1, mobile: device !== 'desktop', scale: 1 });
  await driver.cdp('Emulation.setScrollbarsHidden', { hidden: true }).catch(() => {});
  try {
    return await run(viewport);
  } finally {
    await evaluate(driver, CLEANUP_SCRIPT).catch(() => {});
    await driver.cdp('Emulation.setScrollbarsHidden', { hidden: false }).catch(() => {});
    await driver.setEmulation?.(null).catch(() => {});
  }
}

async function captureStable(
  driver: BrowserDriver,
  url: string,
  viewport: { width: number; height: number },
  fullPage: boolean,
  mask: readonly string[]
): Promise<{ capture: PageCapture; report: MaskReport } | { error: string }> {
  let report: MaskReport = { masked: 0, missing: [], invalid: [] };
  const capture = await capturePage(driver, url, viewport, fullPage, async () => {
    const script = stabilizeScript(mask);
    let raw: unknown;
    try {
      raw = await evaluate(driver, script);
    } catch {
      // A late reload can destroy the execution context mid-script; retry once on the new document
      await driver.sleep(200);
      raw = await evaluate(driver, script).catch(() => null);
    }
    if (typeof raw !== 'string') return;
    try {
      report = { ...report, ...JSON.parse(raw) };
    } catch {
      // keep the empty report
    }
  });
  return 'error' in capture ? capture : { capture, report };
}

/** Both images cut to the area they share */
function overlap(a: DecodedImage, b: DecodedImage) {
  const width = Math.min(a.width, b.width);
  const height = Math.min(a.height, b.height);
  return { width, height, a: cropRgba(a, width, height), b: cropRgba(b, width, height) };
}

export interface BaselineResult {
  baseline: Baseline;
  /** Cells that changed between the two captures of the unchanged page */
  unstableCells: number;
  /** The page height differed between the two captures */
  heightVaries: boolean;
  report: MaskReport;
}

/** Captures the page twice: the first is the baseline, and what differs between the two is marked unstable */
export async function takeBaseline(
  options: { url: string; device: DesignDevice; fullPage: boolean; mask: string[]; name?: string },
  driver: BrowserDriver = paneDriver,
  ops: ImageOps = canvasOps
): Promise<BaselineResult | { error: string }> {
  const shots = await atDevice(driver, options.device, async (viewport) => {
    const first = await captureStable(driver, options.url, viewport, options.fullPage, options.mask);
    if ('error' in first) return first;
    const second = await captureStable(driver, options.url, viewport, options.fullPage, options.mask);
    if ('error' in second) return second;
    return { first, second };
  });
  if ('error' in shots) return shots;
  const { first, second } = shots;
  const [a, b] = await Promise.all([ops.decode(first.capture.data), ops.decode(second.capture.data)]);
  try {
    const shared = overlap(a, b);
    const { mask } = diffPixels(shared.a, shared.b, shared.width, shared.height);
    const unstable = changedCells(mask, shared.width, shared.height);
    const baseline: Baseline = {
      key: baselineKey(options.name, options.url, options.device),
      url: options.url,
      device: options.device,
      fullPage: options.fullPage,
      mask: options.mask,
      capture: first.capture,
      unstable,
      unstableCols: Math.ceil(shared.width / DIFF_CELL_PX),
      takenAt: Date.now(),
    };
    return {
      baseline,
      unstableCells: unstable.reduce((n, v) => n + v, 0),
      heightVaries: first.capture.pageHeight !== second.capture.pageHeight,
      report: first.report,
    };
  } finally {
    a.bitmap.close();
    b.bitmap.close();
  }
}

export interface VisualCheckResult {
  before: PageCapture;
  after: PageCapture;
  diff: PixelDiff;
  /** Unstable cells from the baseline inside the compared area, whose differences were left out */
  ignored: number;
  /** Before (left) and after (right) with the changed regions boxed and numbered, JPEG base64 */
  image: string;
  report: MaskReport;
}

/** Captures the baseline's page again under the same conditions and compares it with the baseline */
export async function checkAgainstBaseline(
  baseline: Baseline,
  driver: BrowserDriver = paneDriver,
  ops: ImageOps = canvasOps
): Promise<VisualCheckResult | { error: string }> {
  const shot = await atDevice(driver, baseline.device, (viewport) =>
    captureStable(driver, baseline.url, viewport, baseline.fullPage, baseline.mask)
  );
  if ('error' in shot) return shot;
  const [before, after] = await Promise.all([ops.decode(baseline.capture.data), ops.decode(shot.capture.data)]);
  try {
    const shared = overlap(before, after);
    const raw = diffPixels(shared.a, shared.b, shared.width, shared.height);
    const { diff, mask, ignored } = ignoreCells(raw.mask, shared.width, shared.height, baseline.unstable, baseline.unstableCols);
    const image = await ops.draw(before.bitmap, after.bitmap, diff, mask, ['Before', 'After']);
    return { before: baseline.capture, after: shot.capture, diff, ignored, image, report: shot.report };
  } finally {
    before.bitmap.close();
    after.bitmap.close();
  }
}
