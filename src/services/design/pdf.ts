/**
 * A minimal PDF writer for pictures: one JPEG per page, each page the size of its picture.
 * Used when the web view cannot print a page to PDF itself, so the slides still export (as pictures).
 */

/** CSS px to PDF points: 96 px = 72 pt, so a 1280×720 slide is a 960×540 pt (13.33×7.5 in) page */
export const PX_TO_PT = 0.75;

export interface PdfImagePage {
  /** JPEG file bytes */
  jpeg: Uint8Array;
  /** Picture size in pixels, as encoded in the JPEG */
  pixelWidth: number;
  pixelHeight: number;
  /** Page size in CSS px (the picture may have more pixels than this, for sharpness) */
  width: number;
  height: number;
}

const encoder = new TextEncoder();

/** A PDF with one full-bleed picture per page */
export function buildImagePdf(pages: PdfImagePage[]): Uint8Array {
  if (pages.length === 0) throw new Error('A PDF needs at least one page');
  const chunks: Uint8Array[] = [];
  const offsets: number[] = [];
  let length = 0;
  const push = (data: string | Uint8Array) => {
    const bytes = typeof data === 'string' ? encoder.encode(data) : data;
    chunks.push(bytes);
    length += bytes.length;
  };
  // Objects: 1 catalog, 2 page tree, then per page: page, content stream, image
  const pageId = (i: number) => 3 + i * 3;
  const objectCount = 2 + pages.length * 3;
  const begin = (id: number) => {
    offsets[id] = length;
    push(`${id} 0 obj\n`);
  };

  // The binary comment line tells tools that the file holds binary data
  push('%PDF-1.4\n');
  push(new Uint8Array([0x25, 0xe2, 0xe3, 0xcf, 0xd3, 0x0a]));
  begin(1);
  push('<< /Type /Catalog /Pages 2 0 R >>\nendobj\n');
  begin(2);
  push(`<< /Type /Pages /Kids [${pages.map((_, i) => `${pageId(i)} 0 R`).join(' ')}] /Count ${pages.length} >>\nendobj\n`);

  pages.forEach((page, i) => {
    const w = round(page.width * PX_TO_PT);
    const h = round(page.height * PX_TO_PT);
    const id = pageId(i);
    begin(id);
    push(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${w} ${h}] /Resources << /XObject << /Im${i} ${id + 2} 0 R >> >> /Contents ${id + 1} 0 R >>\nendobj\n`
    );
    const content = `q ${w} 0 0 ${h} 0 0 cm /Im${i} Do Q`;
    begin(id + 1);
    push(`<< /Length ${encoder.encode(content).length} >>\nstream\n${content}\nendstream\nendobj\n`);
    begin(id + 2);
    push(
      `<< /Type /XObject /Subtype /Image /Width ${page.pixelWidth} /Height ${page.pixelHeight} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${page.jpeg.length} >>\nstream\n`
    );
    push(page.jpeg);
    push('\nendstream\nendobj\n');
  });

  const xref = length;
  push(`xref\n0 ${objectCount + 1}\n0000000000 65535 f \n`);
  for (let id = 1; id <= objectCount; id++) push(`${String(offsets[id]).padStart(10, '0')} 00000 n \n`);
  push(`trailer\n<< /Size ${objectCount + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`);

  const out = new Uint8Array(length);
  let at = 0;
  for (const chunk of chunks) {
    out.set(chunk, at);
    at += chunk.length;
  }
  return out;
}

/** Number of pages in a PDF, from its page objects (best effort: compressed object streams hide them) */
export function countPdfPages(pdf: Uint8Array): number {
  let text = '';
  for (let i = 0; i < pdf.length; i += 0x8000) text += String.fromCharCode(...pdf.subarray(i, i + 0x8000));
  return (text.match(/\/Type\s*\/Page(?![a-zA-Z])/g) ?? []).length;
}

export function base64ToBytes(base64: string): Uint8Array {
  return Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
}

export function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}

const round = (n: number) => Math.round(n * 100) / 100;
