import { capturePage, paneDriver, type BrowserDriver, type PageCapture } from '../browser/actions';
import { DESIGN_DEVICES, type DesignDevice } from './canvas';
import { diffPixels, type PixelDiff } from './visualDiff';

/** Longest side of the comparison image: Claude scales larger images down anyway */
const MAX_IMAGE_PX = 1568;
const LABEL_HEIGHT = 34;
const GAP = 16;
const BOX_COLOR = '#e11d48';

export interface DesignComparison {
  device: DesignDevice;
  viewport: { width: number; height: number };
  design: PageCapture;
  app: PageCapture;
  diff: PixelDiff;
  /** Design (left) and app (right) side by side with the differing regions boxed and numbered, JPEG base64 */
  image: string;
}

/**
 * Captures a design page and the user's app at the same device size, then compares them pixel by pixel.
 * Leaves the app open in the pane and clears the emulation afterwards.
 */
export async function compareDesignWithApp(
  options: { designUrl: string; appUrl: string; device: DesignDevice; fullPage: boolean },
  driver: BrowserDriver = paneDriver
): Promise<DesignComparison | { error: string }> {
  const viewport = DESIGN_DEVICES[options.device];
  await driver.show?.();
  await driver.setEmulation?.({ ...viewport, deviceScaleFactor: 1, mobile: options.device !== 'desktop', scale: 1 });
  // Scrollbars take width from one page and not the other
  await driver.cdp('Emulation.setScrollbarsHidden', { hidden: true }).catch(() => {});
  let design: PageCapture | { error: string };
  let app: PageCapture | { error: string };
  try {
    design = await capturePage(driver, options.designUrl, viewport, options.fullPage);
    if ('error' in design) return { error: `Design page: ${design.error}` };
    app = await capturePage(driver, options.appUrl, viewport, options.fullPage);
    if ('error' in app) return app;
  } finally {
    await driver.cdp('Emulation.setScrollbarsHidden', { hidden: false }).catch(() => {});
    await driver.setEmulation?.(null).catch(() => {});
  }
  const [designPixels, appPixels] = await Promise.all([decodePng(design.data), decodePng(app.data)]);
  const width = Math.min(designPixels.width, appPixels.width);
  const height = Math.min(designPixels.height, appPixels.height);
  const { diff, mask } = diffPixels(cropRgba(designPixels, width, height), cropRgba(appPixels, width, height), width, height);
  const image = await drawComparison(designPixels.bitmap, appPixels.bitmap, diff, mask);
  designPixels.bitmap.close();
  appPixels.bitmap.close();
  return { device: options.device, viewport, design, app, diff, image };
}

export interface DecodedImage {
  bitmap: ImageBitmap;
  width: number;
  height: number;
  data: Uint8ClampedArray;
}

export async function decodePng(base64: string): Promise<DecodedImage> {
  const bytes = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
  const bitmap = await createImageBitmap(new Blob([bytes], { type: 'image/png' }));
  const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) throw new Error('Canvas is not available');
  ctx.drawImage(bitmap, 0, 0);
  return { bitmap, width: bitmap.width, height: bitmap.height, data: ctx.getImageData(0, 0, bitmap.width, bitmap.height).data };
}

/** The top-left width x height of an image, as a tightly packed RGBA buffer */
export function cropRgba(image: DecodedImage, width: number, height: number): Uint8ClampedArray {
  if (image.width === width && image.height === height) return image.data;
  const out = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) out.set(image.data.subarray(y * image.width * 4, (y * image.width + width) * 4), y * width * 4);
  return out;
}

/** `labels` name the left and right images, e.g. Before and After for a visual check */
export async function drawComparison(
  design: ImageBitmap,
  app: ImageBitmap,
  diff: PixelDiff,
  mask: Uint8Array,
  labels: [string, string] = ['Design', 'App']
): Promise<string> {
  const fullWidth = design.width + GAP + app.width;
  const contentHeight = Math.max(design.height, app.height);
  // The labels must stay readable after scaling down, so their strip grows as the scale shrinks
  const roughScale = Math.min(1, MAX_IMAGE_PX / fullWidth, MAX_IMAGE_PX / (contentHeight + LABEL_HEIGHT));
  const labelHeight = Math.round(LABEL_HEIGHT / roughScale);
  const fullHeight = labelHeight + contentHeight;
  const scale = Math.min(1, MAX_IMAGE_PX / fullWidth, MAX_IMAGE_PX / fullHeight);
  const canvas = new OffscreenCanvas(Math.max(1, Math.round(fullWidth * scale)), Math.max(1, Math.round(fullHeight * scale)));
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Canvas is not available');
  ctx.scale(scale, scale);
  ctx.fillStyle = '#e5e7eb';
  ctx.fillRect(0, 0, fullWidth, fullHeight);
  const appX = design.width + GAP;

  ctx.fillStyle = '#111827';
  ctx.font = `600 ${Math.round(labelHeight * 0.55)}px sans-serif`;
  ctx.textBaseline = 'middle';
  ctx.fillText(labels[0], labelHeight * 0.3, labelHeight / 2);
  ctx.fillText(labels[1], appX + labelHeight * 0.3, labelHeight / 2);
  ctx.drawImage(design, 0, labelHeight);
  ctx.drawImage(app, appX, labelHeight);

  // Tint the pixels that differ on the app side
  const overlay = new ImageData(diff.width, diff.height);
  for (let p = 0; p < mask.length; p++) {
    if (!mask[p]) continue;
    overlay.data[p * 4] = 225;
    overlay.data[p * 4 + 1] = 29;
    overlay.data[p * 4 + 2] = 72;
    overlay.data[p * 4 + 3] = 90;
  }
  const tint = new OffscreenCanvas(diff.width, diff.height);
  tint.getContext('2d')?.putImageData(overlay, 0, 0);
  ctx.drawImage(tint, appX, labelHeight);

  // Where one page ends and the other goes on: everything below is only in the longer one
  if (design.height !== app.height) {
    ctx.strokeStyle = '#6b7280';
    ctx.setLineDash([12 / scale, 8 / scale]);
    ctx.lineWidth = 2 / scale;
    const y = labelHeight + diff.height;
    ctx.beginPath();
    ctx.moveTo(0, y);
    ctx.lineTo(fullWidth, y);
    ctx.stroke();
    ctx.setLineDash([]);
  }

  ctx.lineWidth = Math.max(2, 2.5 / scale);
  const badge = Math.max(22, 20 / scale);
  ctx.font = `700 ${Math.round(badge * 0.62)}px sans-serif`;
  ctx.textAlign = 'center';
  diff.regions.forEach((region, i) => {
    for (const offset of [0, appX]) {
      const x = offset + region.x;
      const y = labelHeight + region.y;
      ctx.strokeStyle = BOX_COLOR;
      ctx.strokeRect(x, y, region.width, region.height);
      ctx.fillStyle = BOX_COLOR;
      ctx.fillRect(x, y, badge, badge);
      ctx.fillStyle = '#ffffff';
      ctx.fillText(String(i + 1), x + badge / 2, y + badge / 2 + 1);
    }
  });

  const blob = await canvas.convertToBlob({ type: 'image/jpeg', quality: 0.8 });
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}
