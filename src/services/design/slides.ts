import { evaluate, paneDriver, type BrowserDriver } from '../browser/actions';
import { base64ToBytes, buildImagePdf, bytesToBase64, countPdfPages, type PdfImagePage } from './pdf';

/** A slide is 16:9 at 1280×720 CSS px, which prints to a 13.33×7.5 in page like a PowerPoint slide */
export const SLIDE_WIDTH = 1280;
export const SLIDE_HEIGHT = 720;
/** Most slides one export handles; a talk rarely needs more */
export const MAX_SLIDES = 80;
/** Tallest page exported as one picture when the page has no slides (PDF pages stop at 200 in) */
const MAX_PICTURE_HEIGHT = 14_000;
/** Slides exported as pictures get this many pixels per CSS px, so text stays sharp when projected */
const PICTURE_SCALE = 2;
const READY_TIMEOUT_MS = 15_000;

export const isPdfPath = (path: string) => /[^\\/]\.pdf$/i.test(path.trim());

/** The rules every deck keeps: one PDF page per slide, nothing scrolls */
export const SLIDE_BASE_CSS = `@page { size: ${SLIDE_WIDTH}px ${SLIDE_HEIGHT}px; margin: 0; }
* { box-sizing: border-box; }
html, body { margin: 0; }
body { background: #d4d4d8; -webkit-print-color-adjust: exact; print-color-adjust: exact; }
section.slide { width: ${SLIDE_WIDTH}px; height: ${SLIDE_HEIGHT}px; margin: 24px auto; overflow: hidden; position: relative; break-after: page; page-break-after: always; }
section.slide:last-of-type { break-after: auto; page-break-after: auto; }
@media print { body { background: none; } section.slide { margin: 0; box-shadow: none; } }`;

/** Returned by design create/open {slides: true}, and part of the /slides brief */
export const SLIDES_GUIDELINES = `Slide decks in Dex Design:
- Put the whole deck in one page (index.html) with one <section class="slide"> per slide, in order. Every slide is exactly ${SLIDE_WIDTH}×${SLIDE_HEIGHT} CSS px and must not scroll: anything taller is cut off in the PDF. Start the stylesheet with these rules and keep them:
${SLIDE_BASE_CSS}
- Thai text: load a Thai font from Google Fonts (Sarabun, IBM Plex Sans Thai, Noto Sans Thai, Prompt or Kanit) with a fallback of "Leelawadee UI", "TH Sarabun New", Tahoma, sans-serif, and give it a line height of at least 1.4.
- Make it readable from the back of a room: titles of 48 to 64 px, body text of at least 28 px, one idea per slide and at most about six short lines or bullets. Number the slides in a corner, except the title slide.
- Keep one visual system across the deck: the same colours, margins, title position and footer on every slide. Prefer real screenshots and simple diagrams to walls of text.
- Pictures must be files inside the design project, because the page cannot load files from elsewhere in the workspace. Save screenshots straight into it with browser screenshot {save_as: ".dex/designs/<project>/images/<name>.png"}, or copy existing pictures into .dex/designs/<project>/images/ with run_shell_command, then use <img src="images/<name>.png" alt="...">. Draw diagrams as inline SVG.
- Check the slides with the browser tool on the open page (a screenshot if this model can see images), then export with design export_pdf {project, path: "docs/slides/<name>.pdf"}. It lists slides whose content is cut off: fix those and export again.`;

export interface PdfExport {
  /** PDF file as base64 */
  data: string;
  title: string;
  /** Pages in the PDF (0 when they could not be counted) */
  pages: number;
  /** <section class="slide"> elements on the page */
  slides: number;
  /** print: the web view printed the page (text stays text); images: each slide was captured as a picture */
  method: 'print' | 'images';
  /** 1-based numbers of slides whose content is taller or wider than the slide, so it is cut off */
  overflow: number[];
  /** 1-based numbers of slides that are not 1280×720 */
  offSize: number[];
  /** Why printing failed, when the pictures were used instead */
  printError?: string;
}

interface SlideBox {
  x: number;
  y: number;
  width: number;
  height: number;
  overflow: boolean;
}

interface PageLayout {
  title: string;
  width: number;
  height: number;
  slides: SlideBox[];
}

/** Waits for the document, web fonts and pictures, so nothing prints half loaded */
const READY_SCRIPT = `(async () => {
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const deadline = Date.now() + ${READY_TIMEOUT_MS};
  while (document.readyState !== 'complete' && Date.now() < deadline) await wait(100);
  if (document.fonts && document.fonts.ready) await Promise.race([document.fonts.ready, wait(5000)]);
  await Promise.all([...document.images].filter((img) => !img.complete).map((img) => Promise.race([new Promise((r) => { img.addEventListener('load', r); img.addEventListener('error', r); }), wait(5000)])));
  window.scrollTo(0, 0);
  return true;
})()`;

const LAYOUT_SCRIPT = `JSON.stringify({
  title: document.title,
  width: Math.ceil(document.documentElement.scrollWidth),
  height: Math.ceil(document.documentElement.scrollHeight),
  slides: [...document.querySelectorAll('section.slide')].map((el) => {
    const r = el.getBoundingClientRect();
    return {
      x: r.left + window.scrollX,
      y: r.top + window.scrollY,
      width: r.width,
      height: r.height,
      overflow: el.scrollHeight > el.clientHeight + 2 || el.scrollWidth > el.clientWidth + 2,
    };
  }),
})`;

/** Every slide breaks to a new page except the last, also when slides are wrapped or followed by other elements */
const BREAKS_SCRIPT = `(() => {
  const slides = [...document.querySelectorAll('section.slide')];
  slides.forEach((el, i) => { el.style.breakAfter = i === slides.length - 1 ? 'auto' : 'page'; });
  return slides.length;
})()`;

/**
 * Opens a design page in the pane and turns it into a PDF: printed by the web view (CDP Page.printToPDF), or, if the
 * web view cannot print, one picture per `<section class="slide">` (or one picture of the whole page).
 * Clears the device emulation afterwards; the caller decides what the pane shows next.
 */
export async function exportPageToPdf(url: string, driver: BrowserDriver = paneDriver): Promise<PdfExport | { error: string }> {
  await driver.show?.();
  await driver.setEmulation?.({ width: SLIDE_WIDTH, height: SLIDE_HEIGHT, deviceScaleFactor: 1, mobile: false, scale: 1 });
  try {
    const loadError = await driver.navigate(url);
    if (loadError) return { error: `Could not load the design page: ${loadError}` };
    await settle(driver);
    const layout = await readLayout(driver);
    if (layout.slides.length > MAX_SLIDES) {
      return { error: `The page has ${layout.slides.length} slides; export at most ${MAX_SLIDES} at a time.` };
    }
    const overflow = layout.slides.flatMap((s, i) => (s.overflow ? [i + 1] : []));
    const offSize = layout.slides.flatMap((s, i) =>
      Math.abs(s.width - SLIDE_WIDTH) > 1 || Math.abs(s.height - SLIDE_HEIGHT) > 1 ? [i + 1] : []
    );
    const base = { title: layout.title, slides: layout.slides.length, overflow, offSize };

    if (layout.slides.length) await evaluate(driver, BREAKS_SCRIPT).catch(() => {});
    let printError = '';
    try {
      const printed = await driver.cdp('Page.printToPDF', printOptions(layout.slides.length > 0));
      if (printed?.data) {
        return { ...base, data: printed.data, pages: countPdfPages(base64ToBytes(printed.data)), method: 'print' };
      }
      printError = 'the web view returned no PDF';
    } catch (err) {
      printError = err instanceof Error ? err.message : String(err);
    }

    const pages = await capturePictures(driver, layout);
    if ('error' in pages) return pages;
    return { ...base, data: bytesToBase64(buildImagePdf(pages)), pages: pages.length, method: 'images', printError };
  } finally {
    await driver.setEmulation?.(null).catch(() => {});
  }
}

/** Slides take their page size from the CSS @page rule; any other page prints on A4 */
export function printOptions(hasSlides: boolean): Record<string, unknown> {
  return {
    printBackground: true,
    preferCSSPageSize: true,
    marginTop: 0,
    marginBottom: 0,
    marginLeft: 0,
    marginRight: 0,
    ...(hasSlides ? { paperWidth: SLIDE_WIDTH / 96, paperHeight: SLIDE_HEIGHT / 96 } : { paperWidth: 8.27, paperHeight: 11.69 }),
  };
}

async function settle(driver: BrowserDriver) {
  // The new document may not be ready for scripts the moment navigation returns
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      await evaluate(driver, READY_SCRIPT);
      return;
    } catch {
      await driver.sleep(300);
    }
  }
}

async function readLayout(driver: BrowserDriver): Promise<PageLayout> {
  const raw = await evaluate(driver, LAYOUT_SCRIPT);
  const parsed = JSON.parse(String(raw)) as Partial<PageLayout>;
  return {
    title: String(parsed.title ?? ''),
    width: Number(parsed.width) || SLIDE_WIDTH,
    height: Number(parsed.height) || SLIDE_HEIGHT,
    slides: Array.isArray(parsed.slides) ? parsed.slides.filter((s) => s.width > 0 && s.height > 0) : [],
  };
}

async function capturePictures(driver: BrowserDriver, layout: PageLayout): Promise<PdfImagePage[] | { error: string }> {
  const boxes = layout.slides.length
    ? layout.slides
    : [{ x: 0, y: 0, width: layout.width, height: Math.min(layout.height, MAX_PICTURE_HEIGHT), overflow: false }];
  const scale = layout.slides.length ? PICTURE_SCALE : 1;
  const pages: PdfImagePage[] = [];
  for (const box of boxes) {
    const shot = await driver.cdp('Page.captureScreenshot', {
      format: 'jpeg',
      quality: 90,
      captureBeyondViewport: true,
      clip: { x: box.x, y: box.y, width: box.width, height: box.height, scale },
    });
    if (!shot?.data) return { error: 'Could not capture the slides' };
    const jpeg = base64ToBytes(shot.data);
    const size = jpegSize(jpeg) ?? { width: Math.round(box.width * scale), height: Math.round(box.height * scale) };
    pages.push({ jpeg, pixelWidth: size.width, pixelHeight: size.height, width: box.width, height: box.height });
  }
  return pages;
}

/** Width and height of a JPEG from its frame header (null if the bytes are not a JPEG) */
export function jpegSize(bytes: Uint8Array): { width: number; height: number } | null {
  if (bytes[0] !== 0xff || bytes[1] !== 0xd8) return null;
  let at = 2;
  while (at + 9 < bytes.length) {
    if (bytes[at] !== 0xff) return null;
    const marker = bytes[at + 1];
    const length = (bytes[at + 2] << 8) | bytes[at + 3];
    // SOF0–SOF15 hold the frame size, except DHT (C4), JPG (C8) and DAC (CC)
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      return { height: (bytes[at + 5] << 8) | bytes[at + 6], width: (bytes[at + 7] << 8) | bytes[at + 8] };
    }
    at += 2 + length;
  }
  return null;
}
