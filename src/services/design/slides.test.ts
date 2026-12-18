import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BrowserDriver } from '../browser/actions';
import { COMMENT_MODE_OFF, COMMENT_MODE_ON, READ_COMMENT_PICKS } from './commentScripts';
import { base64ToBytes, buildImagePdf, bytesToBase64, countPdfPages, PX_TO_PT } from './pdf';
import { exportPageToPdf, isPdfPath, jpegSize, printOptions, SLIDE_BASE_CSS, SLIDES_GUIDELINES } from './slides';

const bridge = vi.hoisted(() => ({
  designList: vi.fn(async () => [{ id: 'talk', title: 'Talk', created_at: 1, updated_at: 1, version: 1 }]),
  designVersions: vi.fn(async () => [{ version: 1, summary: 'first', at: 1 }]),
  designPreviewUrl: vi.fn(async () => 'http://127.0.0.1:5000/tok/index.html'),
  listDir: vi.fn(async (_dir: string, _ws?: string) => [{ name: 'index.html', is_dir: false }]),
  readFile: vi.fn(async () => '[]'),
  writeBinaryFile: vi.fn(async () => ({ message: 'saved', backup: null })),
  browserOpen: vi.fn(async () => {}),
  browserNavigate: vi.fn(async () => ({ errorText: '' })),
  browserSetVisible: vi.fn(async () => {}),
  browserSetBounds: vi.fn(async () => {}),
  browserFocusApp: vi.fn(async () => {}),
  browserCdp: vi.fn(async (_method: string, _params?: Record<string, any>): Promise<any> => ({})),
}));
vi.mock('../tauriBridge', () => ({ tauriBridge: bridge }));

/** The smallest byte sequence jpegSize reads: SOI, then an SOF0 header for a width × height picture */
function fakeJpeg(width: number, height: number): Uint8Array {
  return new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x04, 0x00, 0x00, 0xff, 0xc0, 0x00, 0x11, 0x08, height >> 8, height & 0xff, width >> 8, width & 0xff, 0x03, 0, 0, 0, 0xff, 0xd9]);
}

const latin1 = (bytes: Uint8Array) => Array.from(bytes, (b) => String.fromCharCode(b)).join('');

describe('image PDF', () => {
  it('writes one page per picture, sized from CSS px, with a valid cross-reference table', () => {
    const pages = [
      { jpeg: fakeJpeg(2560, 1440), pixelWidth: 2560, pixelHeight: 1440, width: 1280, height: 720 },
      { jpeg: fakeJpeg(2560, 1440), pixelWidth: 2560, pixelHeight: 1440, width: 1280, height: 720 },
    ];
    const pdf = buildImagePdf(pages);
    const text = latin1(pdf);
    expect(text.startsWith('%PDF-1.4\n')).toBe(true);
    expect(text.trimEnd().endsWith('%%EOF')).toBe(true);
    expect(countPdfPages(pdf)).toBe(2);
    expect(text).toContain(`/MediaBox [0 0 ${1280 * PX_TO_PT} ${720 * PX_TO_PT}]`);
    expect(text).toContain('/Width 2560 /Height 1440');
    expect(text).toContain('/Filter /DCTDecode');

    // Every xref entry must point at the start of its object
    const startxref = Number(text.match(/startxref\n(\d+)/)?.[1]);
    expect(text.slice(startxref, startxref + 4)).toBe('xref');
    const entries = text.slice(startxref).split('\n').slice(3, 3 + 8);
    entries.forEach((entry, i) => {
      const offset = Number(entry.slice(0, 10));
      expect(text.slice(offset, offset + `${i + 1} 0 obj`.length)).toBe(`${i + 1} 0 obj`);
    });
    expect(text).toMatch(/trailer\n<< \/Size 9 \/Root 1 0 R >>/);
  });

  it('refuses an empty PDF', () => {
    expect(() => buildImagePdf([])).toThrow(/at least one page/);
  });

  it('counts pages without counting the page tree', () => {
    expect(countPdfPages(new TextEncoder().encode('<< /Type /Pages /Count 2 >> << /Type /Page >> << /Type/Page/Parent 2 0 R >>'))).toBe(2);
  });

  it('round-trips base64', () => {
    const bytes = new Uint8Array([0, 1, 254, 255, 37]);
    expect(Array.from(base64ToBytes(bytesToBase64(bytes)))).toEqual(Array.from(bytes));
  });
});

describe('slide helpers', () => {
  it('reads the size of a JPEG and rejects other data', () => {
    expect(jpegSize(fakeJpeg(1280, 720))).toEqual({ width: 1280, height: 720 });
    expect(jpegSize(new Uint8Array([0x89, 0x50, 0x4e, 0x47]))).toBeNull();
  });

  it('accepts only .pdf paths', () => {
    expect(isPdfPath('docs/slides/talk.pdf')).toBe(true);
    expect(isPdfPath('D:\\proj\\Talk.PDF')).toBe(true);
    expect(isPdfPath('docs/slides/.pdf')).toBe(false);
    expect(isPdfPath('talk.pdf.png')).toBe(false);
  });

  it('prints slides at their CSS page size and other pages on A4', () => {
    expect(printOptions(true)).toMatchObject({ preferCSSPageSize: true, printBackground: true, paperWidth: 1280 / 96, paperHeight: 720 / 96, marginTop: 0 });
    expect(printOptions(false)).toMatchObject({ paperWidth: 8.27, paperHeight: 11.69 });
  });

  it('tells the model the slide format', () => {
    expect(SLIDE_BASE_CSS).toContain('@page { size: 1280px 720px; margin: 0; }');
    expect(SLIDE_BASE_CSS).toContain('break-after: page');
    expect(SLIDES_GUIDELINES).toContain('<section class="slide">');
    expect(SLIDES_GUIDELINES).toContain('.dex/designs/<project>/images/');
    expect(SLIDES_GUIDELINES).toContain('export_pdf');
  });
});

interface FakeOptions {
  slides?: { x: number; y: number; width: number; height: number; overflow: boolean }[];
  print?: () => Promise<unknown>;
  loadError?: string | null;
}

function fakeDriver(options: FakeOptions = {}) {
  const slides = options.slides ?? [
    { x: 80, y: 24, width: 1280, height: 720, overflow: false },
    { x: 80, y: 768, width: 1280, height: 720, overflow: true },
  ];
  const printed = bytesToBase64(new TextEncoder().encode('%PDF-1.7 << /Type /Page >> << /Type /Page >> << /Type /Pages >>'));
  const cdp = vi.fn(async (method: string, params?: Record<string, any>) => {
    if (method === 'Runtime.evaluate') {
      const expression = String(params?.expression);
      if (expression.startsWith('JSON.stringify')) {
        return { result: { value: JSON.stringify({ title: 'Talk', width: 1440, height: 1600, slides }) } };
      }
      return { result: { value: true } };
    }
    if (method === 'Page.printToPDF') return options.print ? options.print() : { data: printed };
    if (method === 'Page.captureScreenshot') return { data: bytesToBase64(fakeJpeg(2560, 1440)) };
    return {};
  });
  const driver: BrowserDriver = {
    navigate: vi.fn(async () => options.loadError ?? null),
    cdp,
    currentUrl: vi.fn(async () => 'http://127.0.0.1:5000/tok/index.html'),
    sleep: vi.fn(async () => {}),
    show: vi.fn(async () => {}),
    setEmulation: vi.fn(async () => {}),
  };
  return { driver, cdp };
}

describe('exportPageToPdf', () => {
  it('prints the page at slide size and reports slides that are cut off', async () => {
    const { driver, cdp } = fakeDriver();
    const res = await exportPageToPdf('http://127.0.0.1:5000/tok/index.html', driver);
    if ('error' in res) throw new Error(res.error);
    expect(driver.setEmulation).toHaveBeenNthCalledWith(1, { width: 1280, height: 720, deviceScaleFactor: 1, mobile: false, scale: 1 });
    expect(driver.setEmulation).toHaveBeenLastCalledWith(null);
    expect(cdp).toHaveBeenCalledWith('Page.printToPDF', expect.objectContaining({ preferCSSPageSize: true, printBackground: true }));
    expect(res).toMatchObject({ method: 'print', pages: 2, slides: 2, overflow: [2], offSize: [], title: 'Talk' });
    expect(cdp).not.toHaveBeenCalledWith('Page.captureScreenshot', expect.anything());
  });

  it('captures each slide as a picture when the web view cannot print', async () => {
    const { driver, cdp } = fakeDriver({ print: async () => Promise.reject(new Error('PrintToPDF is not implemented')) });
    const res = await exportPageToPdf('http://x/index.html', driver);
    if ('error' in res) throw new Error(res.error);
    expect(res).toMatchObject({ method: 'images', pages: 2, slides: 2, printError: 'PrintToPDF is not implemented' });
    expect(cdp).toHaveBeenCalledWith('Page.captureScreenshot', {
      format: 'jpeg',
      quality: 90,
      captureBeyondViewport: true,
      clip: { x: 80, y: 768, width: 1280, height: 720, scale: 2 },
    });
    const pdf = base64ToBytes(res.data);
    expect(countPdfPages(pdf)).toBe(2);
    expect(latin1(pdf)).toContain('/Width 2560 /Height 1440');
  });

  it('exports a page without slides as one picture page when printing fails', async () => {
    const { driver, cdp } = fakeDriver({ slides: [], print: async () => ({}) });
    const res = await exportPageToPdf('http://x/index.html', driver);
    if ('error' in res) throw new Error(res.error);
    expect(res).toMatchObject({ method: 'images', pages: 1, slides: 0, printError: 'the web view returned no PDF' });
    expect(cdp).toHaveBeenCalledWith('Page.captureScreenshot', expect.objectContaining({ clip: { x: 0, y: 0, width: 1440, height: 1600, scale: 1 } }));
  });

  it('flags slides that are not 1280×720', async () => {
    const { driver } = fakeDriver({ slides: [{ x: 0, y: 0, width: 1280, height: 900, overflow: false }] });
    const res = await exportPageToPdf('http://x/index.html', driver);
    if ('error' in res) throw new Error(res.error);
    expect(res.offSize).toEqual([1]);
  });

  it('returns the load error and still clears the emulation', async () => {
    const { driver } = fakeDriver({ loadError: 'net::ERR_CONNECTION_REFUSED' });
    expect(await exportPageToPdf('http://x/index.html', driver)).toEqual({ error: 'Could not load the design page: net::ERR_CONNECTION_REFUSED' });
    expect(driver.setEmulation).toHaveBeenLastCalledWith(null);
  });
});

describe('Export PDF button', () => {
  const printedPdf = bytesToBase64(new TextEncoder().encode('%PDF-1.7 << /Type /Page >> << /Type /Pages >>'));

  function defaultCdp(overrides?: { print?: () => Promise<any>; screenshot?: () => Promise<any> }) {
    return async (method: string, params?: Record<string, any>) => {
      if (method === 'Runtime.evaluate') {
        const expr = String(params?.expression ?? '');
        if (expr === READ_COMMENT_PICKS) return { result: { value: null } };
        if (expr.startsWith('JSON.stringify')) {
          return {
            result: {
              value: JSON.stringify({
                title: 'Talk',
                width: 1280,
                height: 720,
                slides: [{ x: 0, y: 0, width: 1280, height: 720, overflow: false }],
              }),
            },
          };
        }
        return { result: { value: true } };
      }
      if (method === 'Page.printToPDF') return overrides?.print ? overrides.print() : { data: printedPdf };
      if (method === 'Page.captureScreenshot') return overrides?.screenshot ? overrides.screenshot() : { data: bytesToBase64(fakeJpeg(2560, 1440)) };
      return {};
    };
  }

  beforeEach(() => {
    vi.clearAllMocks();
    bridge.designList.mockResolvedValue([{ id: 'talk', title: 'Talk', created_at: 1, updated_at: 1, version: 1 }]);
    bridge.designVersions.mockResolvedValue([{ version: 1, summary: 'first', at: 1 }]);
    bridge.designPreviewUrl.mockResolvedValue('http://127.0.0.1:5000/tok/index.html');
    bridge.listDir.mockImplementation(async (dir: string) => (dir === 'docs/slides' ? [] : [{ name: 'index.html', is_dir: false }]));
    bridge.readFile.mockResolvedValue('[]');
    bridge.browserNavigate.mockResolvedValue({ errorText: '' });
    bridge.browserCdp.mockImplementation(defaultCdp());
  });

  afterEach(async () => {
    const { designCanvas } = await import('./canvas');
    designCanvas.exit();
    vi.useRealTimers();
  });

  it('picks a file name that does not replace an existing PDF', async () => {
    const { freePdfName } = await import('./canvas');
    expect(freePdfName('talk', new Set())).toBe('talk.pdf');
    expect(freePdfName('talk', new Set(['talk.pdf', 'talk-2.pdf']))).toBe('talk-3.pdf');
  });

  it('stops comment mode before exporting, prevents re-entry, and saves the PDF', async () => {
    vi.useFakeTimers();
    const { browserPane } = await import('../browser/pane');
    const { designCanvas } = await import('./canvas');
    browserPane.reportViewport({ x: 0, y: 0, width: 720, height: 600 });
    await designCanvas.open('talk');
    designCanvas.reportFrame({ width: 720, height: 600 });

    // Enable comment mode so its 250ms poll timer is actively running
    designCanvas.setCommenting(true);
    expect(designCanvas.getState().commenting).toBe(true);
    await Promise.resolve();

    let resolvePrint: ((value: { data: string }) => void) | undefined;
    let printStarted!: () => void;
    const onPrintStarted = new Promise<void>((resolve) => { printStarted = resolve; });
    bridge.browserCdp.mockImplementation(
      defaultCdp({
        print: () => {
          printStarted();
          return new Promise((resolve) => { resolvePrint = resolve; });
        },
      })
    );
    bridge.browserCdp.mockClear();
    bridge.designPreviewUrl.mockClear();

    const pending = designCanvas.exportPdf();
    try {
      await onPrintStarted;

      expect(designCanvas.getState().exportingPdf).toBe(true);
      expect(designCanvas.getState().commenting).toBe(false);

      // Comment mode cannot be re-enabled and exportPdf cannot re-enter while exporting
      designCanvas.setCommenting(true);
      expect(designCanvas.getState().commenting).toBe(false);
      await designCanvas.exportPdf();
      expect(bridge.designPreviewUrl).toHaveBeenCalledTimes(1);

      // Advance well past the 250ms comment poll interval while print is still pending
      await vi.advanceTimersByTimeAsync(1000);
      const evals = bridge.browserCdp.mock.calls.filter(([m]) => m === 'Runtime.evaluate').map(([, p]) => String(p?.expression));
      expect(evals).toContain(COMMENT_MODE_OFF);
      expect(evals).not.toContain(READ_COMMENT_PICKS);
      expect(evals).not.toContain(COMMENT_MODE_ON);
    } finally {
      resolvePrint?.({ data: printedPdf });
      await pending;
    }

    expect(designCanvas.getState().exportingPdf).toBe(false);
    expect(designCanvas.getState().notice).toBe('docs/slides/talk.pdf');
    expect(designCanvas.getState().error).toBeNull();
    expect(bridge.writeBinaryFile).toHaveBeenCalledWith('docs/slides/talk.pdf', printedPdf, undefined);
  });

  it('blocks applyDevice during export and restores canvas emulation afterwards', async () => {
    const { browserPane } = await import('../browser/pane');
    const { designCanvas } = await import('./canvas');
    browserPane.reportViewport({ x: 0, y: 0, width: 720, height: 600 });
    designCanvas.setDevice('desktop');
    await designCanvas.open('talk');
    designCanvas.reportFrame({ width: 720, height: 600 });

    let resolvePrint: ((value: { data: string }) => void) | undefined;
    let printStarted!: () => void;
    const onPrintStarted = new Promise<void>((resolve) => { printStarted = resolve; });
    bridge.browserCdp.mockImplementation(
      defaultCdp({
        print: () => {
          printStarted();
          return new Promise((resolve) => { resolvePrint = resolve; });
        },
      })
    );
    bridge.browserCdp.mockClear();

    const pending = designCanvas.exportPdf();
    try {
      await onPrintStarted;

      // Simulate ResizeObserver reporting a new frame (e.g. notices collapsing) and a device switch mid-export
      designCanvas.reportFrame({ width: 640, height: 580 });
      designCanvas.setDevice('mobile');
      await Promise.resolve();

      const overridesDuringExport = bridge.browserCdp.mock.calls
        .filter(([m]) => m === 'Emulation.setDeviceMetricsOverride')
        .map(([, p]) => p);
      expect(overridesDuringExport).toEqual([{ width: 1280, height: 720, deviceScaleFactor: 1, mobile: false, scale: 1 }]);
    } finally {
      resolvePrint?.({ data: printedPdf });
      await pending;
    }

    // After export finishes, canvas.open restored the emulation for the current device (mobile) and frame
    const lastOverride = bridge.browserCdp.mock.calls
      .filter(([m]) => m === 'Emulation.setDeviceMetricsOverride')
      .map(([, p]) => p)
      .at(-1);
    expect(lastOverride).toMatchObject({ width: 390, mobile: true, scale: 1 });
    expect(designCanvas.getState().exportingPdf).toBe(false);
  });

  it('restores the canvas and preserves the error message if export throws or fails', async () => {
    const { browserPane } = await import('../browser/pane');
    const { designCanvas } = await import('./canvas');
    browserPane.reportViewport({ x: 0, y: 0, width: 720, height: 600 });
    designCanvas.setDevice('desktop');
    await designCanvas.open('talk');
    designCanvas.reportFrame({ width: 720, height: 600 });

    // 1. exportPageToPdf throws during navigation — restore open() must still run and must not wipe error
    bridge.browserNavigate.mockRejectedValueOnce(new Error('Webview crashed'));
    bridge.browserCdp.mockClear();

    await designCanvas.exportPdf();
    expect(designCanvas.getState().exportingPdf).toBe(false);
    expect(designCanvas.getState().error).toBe('Webview crashed');
    expect(bridge.browserCdp).toHaveBeenCalledWith(
      'Emulation.setDeviceMetricsOverride',
      expect.objectContaining({ width: 1440, scale: 0.5 })
    );

    // 2. exportPageToPdf returns { error } — canvas is restored and error is shown
    bridge.browserCdp.mockImplementation(
      defaultCdp({
        print: async () => Promise.reject(new Error('no print')),
        screenshot: async () => ({}),
      })
    );
    bridge.browserCdp.mockClear();

    await designCanvas.exportPdf();
    expect(designCanvas.getState().exportingPdf).toBe(false);
    expect(designCanvas.getState().error).toBe('Could not capture the slides');
    expect(bridge.browserCdp).toHaveBeenCalledWith(
      'Emulation.setDeviceMetricsOverride',
      expect.objectContaining({ width: 1440, scale: 0.5 })
    );
  });
});
