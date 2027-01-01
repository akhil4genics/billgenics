/**
 * Renders synthetic documents for tests and benchmarks. Nothing binary is
 * committed: images and PDFs are generated from the text lines in documents.ts.
 */
import sharp from 'sharp';

export type RenderStyle = 'clean' | 'faded' | 'crumpled';

const escapeXml = (text: string) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** Monospace receipt image. `faded` lowers contrast; `crumpled` skews and blurs. */
export async function renderReceiptPng(lines: string[], style: RenderStyle = 'clean', width = 720): Promise<Buffer> {
  const lineHeight = 30;
  const height = lines.length * lineHeight + 80;
  const ink = style === 'faded' ? '#b9b9b9' : '#111111';
  const text = lines
    .map((line, i) => `<text x="30" y="${60 + i * lineHeight}" xml:space="preserve">${escapeXml(line)}</text>`)
    .join('');
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">
    <rect width="100%" height="100%" fill="#fdfdfb"/>
    <g font-family="Courier, monospace" font-size="21" fill="${ink}">${text}</g></svg>`;
  let image = sharp(Buffer.from(svg));
  if (style === 'crumpled') image = image.rotate(2.5, { background: '#d8d4cc' }).blur(0.8);
  return image.png().toBuffer();
}

/** Minimal, valid, text-only PDF (one content stream per page, Helvetica). */
export function renderPdf(pages: string[][]): Buffer {
  const objects: string[] = [];
  const add = (body: string) => objects.push(body);
  const pageCount = pages.length;
  const kids = pages.map((_, i) => `${4 + i * 2} 0 R`).join(' ');

  add('<< /Type /Catalog /Pages 2 0 R >>');
  add(`<< /Type /Pages /Kids [${kids}] /Count ${pageCount} >>`);
  add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>');
  pages.forEach((lines, i) => {
    const escaped = lines.map((line) => line.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)'));
    const stream = `BT /F1 11 Tf 50 790 Td 14 TL\n${escaped.map((line) => `(${line}) Tj T*`).join('\n')}\nET`;
    add(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents ${5 + i * 2} 0 R /Resources << /Font << /F1 3 0 R >> >> >>`);
    add(`<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}\nendstream`);
  });

  let pdf = '%PDF-1.4\n';
  const offsets: number[] = [];
  objects.forEach((body, i) => {
    offsets.push(Buffer.byteLength(pdf));
    pdf += `${i + 1} 0 obj\n${body}\nendobj\n`;
  });
  const xref = Buffer.byteLength(pdf);
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  pdf += offsets.map((offset) => `${String(offset).padStart(10, '0')} 00000 n \n`).join('');
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(pdf, 'latin1');
}

/** A PDF whose pages carry no text layer, standing in for a scan. */
export function renderScannedPdf(pageCount = 1): Buffer {
  return renderPdf(Array.from({ length: pageCount }, () => []));
}
