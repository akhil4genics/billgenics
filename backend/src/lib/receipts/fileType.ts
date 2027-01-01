/** Content sniffing by magic bytes. File extensions and browser MIME types are never trusted. */

export type FileKind = 'jpeg' | 'png' | 'webp' | 'heic' | 'pdf';

const HEIC_BRANDS = new Set(['heic', 'heix', 'hevc', 'hevx', 'heim', 'heis', 'mif1', 'msf1', 'heif']);

function ascii(buffer: Uint8Array, start: number, end: number): string {
  return String.fromCharCode(...buffer.subarray(start, end));
}

export function detectFileKind(buffer: Uint8Array): FileKind | null {
  if (buffer.length < 12) return null;
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return 'jpeg';
  if (buffer[0] === 0x89 && ascii(buffer, 1, 4) === 'PNG' && buffer[4] === 0x0d && buffer[5] === 0x0a) return 'png';
  if (ascii(buffer, 0, 4) === 'RIFF' && ascii(buffer, 8, 12) === 'WEBP') return 'webp';
  if (ascii(buffer, 4, 8) === 'ftyp' && HEIC_BRANDS.has(ascii(buffer, 8, 12))) return 'heic';
  // The PDF spec allows the header anywhere in the first 1024 bytes.
  if (ascii(buffer, 0, Math.min(buffer.length, 1024)).includes('%PDF-')) return 'pdf';
  return null;
}

export const KIND_CONTENT_TYPE: Record<FileKind, string> = {
  jpeg: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp',
  heic: 'image/heic',
  pdf: 'application/pdf',
};

export const ACCEPTED_CONTENT_TYPES = ['image/jpeg', 'image/png', 'image/webp', 'image/heic', 'image/heif', 'application/pdf'];
