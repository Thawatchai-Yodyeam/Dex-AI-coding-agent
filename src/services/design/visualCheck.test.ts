import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { BrowserDriver } from '../browser/actions';
import {
  CLEANUP_SCRIPT,
  MAX_BASELINES,
  baselines,
  changedCells,
  checkAgainstBaseline,
  ignoreCells,
  parseMask,
  stabilizeScript,
  takeBaseline,
  type Baseline,
  type ImageOps,
} from './visualCheck';
import { DIFF_CELL_PX } from './visualDiff';

type Rgb = [number, number, number];

interface FakeImage {
  width: number;
  height: number;
  data: Uint8ClampedArray;
}

function solid(width: number, height: number, [r, g, b]: Rgb = [255, 255, 255]): FakeImage {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let p = 0; p < width * height; p++) data.set([r, g, b, 255], p * 4);
  return { width, height, data };
}

function paint(image: FakeImage, x: number, y: number, w: number, h: number, [r, g, b]: Rgb): FakeImage {
  const out = { ...image, data: new Uint8ClampedArray(image.data) };
  for (let yy = y; yy < y + h; yy++) for (let xx = x; xx < x + w; xx++) out.data.set([r, g, b, 255], (yy * image.width + xx) * 4);
  return out;
}

const BLACK: Rgb = [0, 0, 0];

/** Each capture returns the next PNG name; decode turns the name into the matching fake image */
function setup(shots: string[], images: Record<string, FakeImage>, opts: { loadError?: string } = {}) {
  const queue = [...shots];
  const evaluated: string[] = [];
  const driver = {
    navigate: vi.fn(async () => opts.loadError ?? null),
    currentUrl: vi.fn(async () => 'http://localhost:5173/'),
    sleep: vi.fn(async () => {}),
    show: vi.fn(async () => {}),
    setEmulation: vi.fn(async () => {}),
    cdp: vi.fn(async (method: string, params: Record<string, any> = {}) => {
      if (method === 'Page.captureScreenshot') return { data: queue.shift() };
      if (method === 'Page.getLayoutMetrics') {
        const next = images[queue[0]];
        return { cssContentSize: { height: next?.height ?? 900 } };
      }
      if (method !== 'Runtime.evaluate') return {};
      const expr = String(params.expression ?? '');
      evaluated.push(expr);
      if (expr.includes('__dex_visual_style')) return { result: { value: JSON.stringify({ masked: 1, missing: ['.gone'], invalid: [] }) } };
      if (expr.startsWith('JSON.stringify({ url')) return { result: { value: JSON.stringify({ url: 'http://localhost:5173/', title: 'App', ready: 'complete' }) } };
      return { result: { value: true } };
    }),
  } satisfies BrowserDriver;
  const drawn: { labels: [string, string]; regions: number }[] = [];
  const ops: ImageOps = {
    decode: async (name) => ({ ...images[name], bitmap: { close: () => {} } as ImageBitmap }),
    draw: async (_a, _b, diff, _mask, labels) => {
      drawn.push({ labels, regions: diff.regions.length });
      return 'JPEG';
    },
  };
  return { driver, ops, evaluated, drawn };
}

describe('parseMask', () => {
  it('takes a list or a single selector, trimmed and without repeats', () => {
    expect(parseMask(undefined)).toEqual([]);
    expect(parseMask('#clock')).toEqual(['#clock']);
    expect(parseMask([' .ad ', '.ad', '', '#clock'])).toEqual(['.ad', '#clock']);
  });

  it('refuses anything else', () => {
    expect(parseMask([1])).toMatchObject({ error: expect.stringMatching(/CSS selectors/) });
    expect(parseMask({ a: 1 })).toMatchObject({ error: expect.stringMatching(/CSS selectors/) });
    expect(parseMask(Array.from({ length: 21 }, (_, i) => `.x${i}`))).toMatchObject({ error: expect.stringMatching(/at most/) });
    expect(parseMask(['x'.repeat(201)])).toMatchObject({ error: expect.stringMatching(/under/) });
  });
});

describe('stabilizeScript', () => {
  it('is valid JavaScript that carries the selectors as data and bounds font waiting', () => {
    const script = stabilizeScript(['#clock', 'a[href="x"]']);
    expect(() => new Function(script)).not.toThrow();
    expect(script).toContain(JSON.stringify(['#clock', 'a[href="x"]']));
    expect(script).toMatch(/animation: none !important/);
    expect(script).toContain('Promise.race([document.fonts.ready');
  });

  it('exports a valid CLEANUP_SCRIPT removing the injected style and mask overlays', () => {
    expect(() => new Function(CLEANUP_SCRIPT)).not.toThrow();
    expect(CLEANUP_SCRIPT).toContain('__dex_visual_style');
    expect(CLEANUP_SCRIPT).toContain('[data-dex-mask]');
  });
});

describe('changedCells and ignoreCells', () => {
  const width = DIFF_CELL_PX * 4;
  const height = DIFF_CELL_PX * 2;
  const mask = new Uint8Array(width * height);
  const mark = (x: number, y: number, w: number, h: number) => {
    for (let yy = y; yy < y + h; yy++) for (let xx = x; xx < x + w; xx++) mask[yy * width + xx] = 1;
  };
  mark(0, 0, 10, 10); // cell (0, 0)
  mark(DIFF_CELL_PX * 3, DIFF_CELL_PX, 12, 12); // cell (3, 1)

  it('marks the cells that hold a differing pixel', () => {
    const cells = changedCells(mask, width, height);
    expect([...cells]).toEqual([1, 0, 0, 0, 0, 0, 0, 1]);
  });

  it('leaves out the unstable cells and regroups the rest', () => {
    const unstable = new Uint8Array(8);
    unstable[0] = 1;
    const { diff, mask: kept, ignored } = ignoreCells(mask, width, height, unstable, 4);
    expect(ignored).toBe(1);
    expect(diff.mismatched).toBe(144);
    expect(kept[0]).toBe(0);
    expect(diff.regions).toEqual([{ x: DIFF_CELL_PX * 3, y: DIFF_CELL_PX, width: DIFF_CELL_PX, height: DIFF_CELL_PX, mismatch: 0.25 }]);
  });

  it('only counts unstable cells inside the compared area', () => {
    const unstable = new Uint8Array(4 * 5);
    unstable[4 * 4] = 1; // row 4, below the compared height
    expect(ignoreCells(mask, width, height, unstable, 4).ignored).toBe(0);
    expect(ignoreCells(mask, width, height, unstable, 4).diff.regions).toHaveLength(2);
  });
});

describe('takeBaseline and checkAgainstBaseline', () => {
  const page = solid(96, 96);
  // A clock in the top-left corner ticks between the two baseline captures
  const ticked = paint(page, 2, 2, 8, 8, BLACK);
  const options = { url: 'http://localhost:5173/', device: 'mobile' as const, fullPage: true, mask: ['#ad', '.gone'] };

  it('captures the page twice at the device size and marks what moved as unstable', async () => {
    const { driver, ops, evaluated } = setup(['A1', 'A2'], { A1: page, A2: ticked });
    const res = await takeBaseline(options, driver, ops);
    if ('error' in res) throw new Error(res.error);
    expect(res.unstableCells).toBe(1);
    expect(res.heightVaries).toBe(false);
    expect(res.report).toEqual({ masked: 1, missing: ['.gone'], invalid: [] });
    expect(res.baseline).toMatchObject({ key: 'http://localhost:5173/ @ mobile', device: 'mobile', unstableCols: 4 });
    expect(res.baseline.capture.data).toBe('A1');
    expect(driver.navigate).toHaveBeenCalledTimes(2);
    expect(driver.setEmulation).toHaveBeenNthCalledWith(1, { width: 390, height: 844, deviceScaleFactor: 1, mobile: true, scale: 1 });
    expect(driver.setEmulation).toHaveBeenLastCalledWith(null);
    expect(driver.cdp).toHaveBeenLastCalledWith('Emulation.setScrollbarsHidden', { hidden: false });
    expect(evaluated.filter((e) => e.includes(JSON.stringify(options.mask)))).toHaveLength(2);
    expect(evaluated).toContain(CLEANUP_SCRIPT);
  });

  it('reports a real change and ignores the unstable area', async () => {
    const before = setup(['A1', 'A2'], { A1: page, A2: ticked });
    const res = await takeBaseline(options, before.driver, before.ops);
    if ('error' in res) throw new Error(res.error);
    // The clock ticked again, and a button below it turned black
    const after = paint(paint(page, 4, 4, 6, 6, BLACK), 50, 60, 30, 20, BLACK);
    const now = setup(['B'], { A1: page, B: after });
    const check = await checkAgainstBaseline(res.baseline, now.driver, now.ops);
    if ('error' in check) throw new Error(check.error);
    expect(check.ignored).toBe(1);
    expect(check.diff.regions).toHaveLength(1);
    expect(check.diff.regions[0]).toMatchObject({ x: 48, y: 48 });
    expect(check.image).toBe('JPEG');
    expect(now.drawn).toEqual([{ labels: ['Before', 'After'], regions: 1 }]);
    expect(check.before.data).toBe('A1');
    expect(check.after.data).toBe('B');
    expect(now.evaluated).toContain(CLEANUP_SCRIPT);
  });

  it('compares the shared area when the page height changed', async () => {
    const base = setup(['A1', 'A2'], { A1: page, A2: page });
    const res = await takeBaseline(options, base.driver, base.ops);
    if ('error' in res) throw new Error(res.error);
    const now = setup(['B'], { A1: page, B: solid(96, 140) });
    const check = await checkAgainstBaseline(res.baseline, now.driver, now.ops);
    if ('error' in check) throw new Error(check.error);
    expect(check.diff.height).toBe(96);
    expect(check.diff.regions).toEqual([]);
    expect(check.before.pageHeight).toBe(96);
    expect(check.after.pageHeight).toBe(140);
  });

  it('returns a load error and still restores the pane', async () => {
    const { driver, ops, evaluated } = setup([], {}, { loadError: 'net::ERR_CONNECTION_REFUSED' });
    const res = await takeBaseline(options, driver, ops);
    expect(res).toEqual({ error: expect.stringMatching(/is the server running/) });
    expect(driver.setEmulation).toHaveBeenLastCalledWith(null);
    expect(evaluated).toContain(CLEANUP_SCRIPT);
  });

  it('swallows cleanup evaluation errors in finally without failing the capture', async () => {
    const { driver, ops } = setup(['A1', 'A2'], { A1: page, A2: page });
    const baseCdp = driver.cdp;
    driver.cdp = vi.fn(async (method: string, params: Record<string, any> = {}) => {
      if (method === 'Runtime.evaluate' && params.expression === CLEANUP_SCRIPT) {
        throw new Error('Target closed');
      }
      return baseCdp(method, params);
    });
    const res = await takeBaseline(options, driver, ops);
    expect('error' in res).toBe(false);
    expect(driver.setEmulation).toHaveBeenLastCalledWith(null);
  });

  it('waits past stale prev-document markers on reload and retries stabilizeScript if context is destroyed', async () => {
    const { driver, ops } = setup(['A1', 'A2'], { A1: page, A2: page });
    const baseCdp = driver.cdp;
    let navCount = 0;
    driver.navigate = vi.fn(async () => {
      navCount++;
      return null;
    });
    let shot2InfoPolls = 0;
    let shot2StabilizeAttempts = 0;
    driver.cdp = vi.fn(async (method: string, params: Record<string, any> = {}) => {
      if (method === 'Runtime.evaluate') {
        const expr = String(params.expression ?? '');
        if (navCount === 2 && expr.startsWith('JSON.stringify({ url')) {
          shot2InfoPolls++;
          // First two polls see the old document (prev: true), third sees the reloaded document
          return {
            result: {
              value: JSON.stringify({
                url: 'http://localhost:5173/',
                title: 'App',
                ready: 'complete',
                prev: shot2InfoPolls <= 2,
              }),
            },
          };
        }
        if (navCount === 2 && expr.includes('__dex_visual_style') && expr !== CLEANUP_SCRIPT) {
          shot2StabilizeAttempts++;
          if (shot2StabilizeAttempts === 1) throw new Error('Execution context was destroyed.');
          return { result: { value: JSON.stringify({ masked: 2, missing: [], invalid: [] }) } };
        }
      }
      return baseCdp(method, params);
    });

    const res = await takeBaseline(options, driver, ops);
    if ('error' in res) throw new Error(res.error);
    expect(shot2InfoPolls).toBe(3);
    expect(shot2StabilizeAttempts).toBe(2);
  });

  it('caps waiting on same-document navigations where prev stays true and cleans up the marker', async () => {
    const { driver, ops } = setup(['A1', 'A2'], { A1: page, A2: page });
    const baseCdp = driver.cdp;
    const seen: string[] = [];
    let infoPolls = 0;
    driver.cdp = vi.fn(async (method: string, params: Record<string, any> = {}) => {
      if (method === 'Runtime.evaluate') {
        const expr = String(params.expression ?? '');
        seen.push(expr);
        if (expr.startsWith('JSON.stringify({ url')) {
          infoPolls++;
          return { result: { value: JSON.stringify({ url: 'http://localhost:5173/#tab', title: 'App', ready: 'complete', prev: true }) } };
        }
      }
      return baseCdp(method, params);
    });

    const res = await takeBaseline({ ...options, url: 'http://localhost:5173/#tab' }, driver, ops);
    expect('error' in res).toBe(false);
    // 2 shots × (5 capped polls + 1 accepting poll) = 12 polls total, never hanging
    expect(infoPolls).toBe(12);
    expect(seen).toContain('delete window.__dex_nav_prev');
  });
});

describe('baselines', () => {
  beforeEach(() => baselines.clear());

  const make = (key: string, url = 'http://localhost:5173/', device: Baseline['device'] = 'desktop'): Baseline => ({
    key,
    url,
    device,
    fullPage: true,
    mask: [],
    capture: { url, title: '', data: key, width: 1440, height: 900, pageHeight: 900 },
    unstable: new Uint8Array(0),
    unstableCols: 0,
    takenAt: 0,
  });

  it('finds a baseline by name, by url and device, or the only one there is', () => {
    baselines.save('D:\\proj', make('home'));
    expect(baselines.find('D:\\proj', {})).toMatchObject({ key: 'home' });
    baselines.save('D:\\proj', make('home-mobile', 'http://localhost:5173/', 'mobile'));
    baselines.save('D:\\other', make('elsewhere'));
    expect(baselines.find('D:\\proj', { name: 'home-mobile' })).toMatchObject({ device: 'mobile' });
    expect(baselines.find('D:\\proj', { url: 'http://localhost:5173/', device: 'desktop' })).toMatchObject({ key: 'home' });
    expect(baselines.find('D:\\proj', { url: 'http://localhost:5173/' })).toMatchObject({ error: expect.stringMatching(/Several/) });
    expect(baselines.find('D:\\proj', {})).toMatchObject({ error: expect.stringMatching(/"home", "home-mobile"/) });
    expect(baselines.find('D:\\proj', { name: 'elsewhere' })).toMatchObject({ error: expect.stringMatching(/No baseline named/) });
    expect(baselines.find('D:\\empty', {})).toMatchObject({ error: expect.stringMatching(/no baselines yet/) });
  });

  it('matches a baseline by its post-redirect capture.url as well as the original url', () => {
    const redirected: Baseline = {
      ...make('http://localhost:5173/ @ desktop', 'http://localhost:5173/', 'desktop'),
      capture: { url: 'http://localhost:5173/dashboard', title: 'Dashboard', data: 'A1', width: 1440, height: 900, pageHeight: 900 },
    };
    baselines.save('D:\\proj', redirected);
    expect(baselines.find('D:\\proj', { url: 'http://localhost:5173/dashboard' })).toMatchObject({ key: redirected.key });
    expect(baselines.find('D:\\proj', { url: 'http://localhost:5173/' })).toMatchObject({ key: redirected.key });
    baselines.save('D:\\proj', {
      ...make('http://localhost:5173/ @ mobile', 'http://localhost:5173/', 'mobile'),
      capture: { url: 'http://localhost:5173/dashboard', title: 'Dashboard', data: 'A2', width: 390, height: 844, pageHeight: 844 },
    });
    expect(baselines.find('D:\\proj', { url: 'http://localhost:5173/dashboard' })).toMatchObject({ error: expect.stringMatching(/Several/) });
    expect(baselines.find('D:\\proj', { url: 'http://localhost:5173/dashboard', device: 'mobile' })).toMatchObject({ device: 'mobile' });
  });

  it('keeps the newest ones, and replaces a baseline taken again under the same name', () => {
    for (let i = 0; i < MAX_BASELINES + 2; i++) baselines.save('D:\\proj', make(`p${i}`));
    const keys = baselines.list('D:\\proj').map((b) => b.key);
    expect(keys).toHaveLength(MAX_BASELINES);
    expect(keys[0]).toBe('p2');
    baselines.save('D:\\proj', make('p2'));
    expect(baselines.list('D:\\proj').map((b) => b.key).at(-1)).toBe('p2');
    expect(baselines.list('D:\\proj')).toHaveLength(MAX_BASELINES);
  });
});
