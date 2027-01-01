/**
 * Turns an uploaded file into the cheapest model input that still preserves
 * small print: embedded text for digital PDFs, the native PDF for scans, and
 * re-encoded (optionally tiled) images for photos.
 */
import sharp, { type Sharp } from 'sharp';
import { detectFileKind, type FileKind } from './fileType';
import type { DocumentPart, PreprocessStrategy } from './provider';

export interface PreprocessOptions {
  maxFileSizeBytes: number;
  maxPages: number;
}

export interface PreparedDocument {
  kind: FileKind;
  strategy: PreprocessStrategy;
  parts: DocumentPart[];
  pageCount: number;
  /** Non-fatal observations, e.g. LOW_RESOLUTION. Surfaced as validation warnings. */
  notes: string[];
}

/** Permanent, user-facing rejection: retrying the same file can never succeed. */
export class DocumentRejectedError extends Error {
  constructor(
    public readonly code: string,
    message: string
  ) {
    super(message);
    this.name = 'DocumentRejectedError';
  }
}

// Decompression-bomb guard: a 10 MB file may not expand past ~50 megapixels.
const MAX_INPUT_PIXELS = 50_000_000;
const MAX_LONG_EDGE = 2000;
const TILE_WIDTH = 1200;
const TILE_HEIGHT = 1800;
const TILE_OVERLAP = 180;
const MAX_TILES = 5;
const TALL_ASPECT_RATIO = 2.6;
const LOW_RESOLUTION_SHORT_EDGE = 500;
const JPEG_QUALITY = 88;
const BEDROCK_INLINE_LIMIT_BYTES = 20 * 1024 * 1024;

export async function preprocessDocument(buffer: Buffer, options: PreprocessOptions): Promise<PreparedDocument> {
  if (buffer.length > options.maxFileSizeBytes) {
    throw new DocumentRejectedError('FILE_TOO_LARGE', 'File exceeds the maximum upload size');
  }
  const kind = detectFileKind(buffer);
  if (!kind) {
    throw new DocumentRejectedError('UNSUPPORTED_FILE_TYPE', 'File is not a JPEG, PNG, WebP, HEIC or PDF');
  }
  return kind === 'pdf' ? preprocessPdf(buffer, options) : preprocessImage(buffer, kind);
}

/* ─── Images ─────────────────────────────────────────────────────────────── */

async function decodeHeic(buffer: Buffer): Promise<Buffer> {
  // sharp's prebuilt binaries ship without an HEVC decoder, so HEIC goes through libheif (WASM).
  const convert = (await import('heic-convert')).default;
  const output = await convert({ buffer: new Uint8Array(buffer), format: 'JPEG', quality: 0.92 });
  return Buffer.from(output);
}

/** Tile boundaries for a tall image: overlapping bands, last band flush with the bottom. */
export function planTiles(height: number, tileHeight = TILE_HEIGHT, overlap = TILE_OVERLAP, maxTiles = MAX_TILES) {
  if (height <= tileHeight) return [{ top: 0, height }];
  let band = tileHeight;
  let count = Math.ceil((height - overlap) / (band - overlap));
  if (count > maxTiles) {
    // Too long for the tile budget: stretch the bands rather than dropping the tail.
    count = maxTiles;
    band = Math.ceil((height + overlap * (count - 1)) / count);
  }
  const tiles: { top: number; height: number }[] = [];
  for (let i = 0; i < count; i++) {
    const top = i === count - 1 ? height - band : i * (band - overlap);
    tiles.push({ top: Math.max(0, top), height: Math.min(band, height) });
  }
  return tiles;
}

async function preprocessImage(input: Buffer, kind: FileKind): Promise<PreparedDocument> {
  const notes: string[] = [];
  let source = input;
  try {
    if (kind === 'heic') source = await decodeHeic(input);

    // .rotate() with no angle applies the EXIF orientation; re-encoding drops all metadata (GPS, device).
    const upright = await sharp(source, { limitInputPixels: MAX_INPUT_PIXELS, failOn: 'error' })
      .rotate()
      .toBuffer({ resolveWithObject: true });
    const { width, height } = upright.info;

    if (Math.min(width, height) < LOW_RESOLUTION_SHORT_EDGE) notes.push('LOW_RESOLUTION');

    const encode = (pipeline: Sharp) =>
      pipeline.flatten({ background: '#ffffff' }).jpeg({ quality: JPEG_QUALITY, chromaSubsampling: '4:4:4' }).toBuffer();

    if (height / width >= TALL_ASPECT_RATIO) {
      // Long receipt: a single downscaled image would make the text unreadable.
      const scale = Math.min(1, TILE_WIDTH / width);
      const scaledWidth = Math.round(width * scale);
      const scaledHeight = Math.round(height * scale);
      const scaled = await sharp(upright.data, { limitInputPixels: MAX_INPUT_PIXELS })
        .resize({ width: scaledWidth, height: scaledHeight, fit: 'fill' })
        .toBuffer();
      const tiles = planTiles(scaledHeight);
      const parts: DocumentPart[] = [];
      for (const tile of tiles) {
        const bytes = await encode(
          sharp(scaled).extract({ left: 0, top: tile.top, width: scaledWidth, height: tile.height })
        );
        parts.push({ type: 'image', format: 'jpeg', bytes });
      }
      return { kind, strategy: tiles.length > 1 ? 'image_tiled' : 'image', parts, pageCount: 1, notes };
    }

    const bytes = await encode(
      sharp(upright.data, { limitInputPixels: MAX_INPUT_PIXELS }).resize({
        width: MAX_LONG_EDGE,
        height: MAX_LONG_EDGE,
        fit: 'inside',
        withoutEnlargement: true,
      })
    );
    return { kind, strategy: 'image', parts: [{ type: 'image', format: 'jpeg', bytes }], pageCount: 1, notes };
  } catch (error) {
    if (error instanceof DocumentRejectedError) throw error;
    const message = (error as Error).message || '';
    if (/pixel limit/i.test(message)) {
      throw new DocumentRejectedError('IMAGE_TOO_LARGE', 'Image dimensions are too large to process safely');
    }
    throw new DocumentRejectedError('CORRUPT_FILE', 'Image could not be decoded');
  }
}

/* ─── PDFs ───────────────────────────────────────────────────────────────── */

// unpdf is ESM-only and this package compiles to CommonJS, where TypeScript
// would rewrite import() to require(). Indirection keeps it a real dynamic import.
const importEsm = new Function('specifier', 'return import(specifier)') as (specifier: string) => Promise<unknown>;

interface Unpdf {
  getDocumentProxy(data: Uint8Array): Promise<{ numPages: number; destroy?: () => Promise<void> }>;
  extractText(pdf: unknown, options: { mergePages: false }): Promise<{ totalPages: number; text: string[] }>;
}

const MIN_CHARS_PER_PAGE = 40;
const AMOUNT_PATTERN = /\d+[.,]\d{2}\b/;

/** Embedded text is only trusted when every page has real content and the document contains amounts. */
export function isReliablePdfText(pages: string[]): boolean {
  if (pages.length === 0) return false;
  const joined = pages.join('\n');
  if (!AMOUNT_PATTERN.test(joined)) return false;
  for (const page of pages) {
    const compact = page.replace(/\s+/g, '');
    if (compact.length < MIN_CHARS_PER_PAGE) return false;
    const garbage = (compact.match(/[\uFFFD\u0000-\u0008\uE000-\uF8FF]/g) ?? []).length;
    if (garbage / compact.length > 0.02) return false;
  }
  return true;
}

async function preprocessPdf(buffer: Buffer, options: PreprocessOptions): Promise<PreparedDocument> {
  const unpdf = (await importEsm('unpdf')) as Unpdf;
  let pages: string[] = [];
  let pageCount: number;
  try {
    // pdf.js takes ownership of the array it is given, so hand it a copy.
    const pdf = await unpdf.getDocumentProxy(new Uint8Array(buffer));
    pageCount = pdf.numPages;
    if (pageCount > options.maxPages) {
      // Reject instead of silently reading the first N pages: a truncated bill gives wrong totals.
      throw new DocumentRejectedError('TOO_MANY_PAGES', `PDF has ${pageCount} pages; the limit is ${options.maxPages}`);
    }
    try {
      pages = (await unpdf.extractText(pdf, { mergePages: false })).text;
    } catch {
      pages = [];
    }
  } catch (error) {
    if (error instanceof DocumentRejectedError) throw error;
    const name = (error as { name?: string }).name ?? '';
    if (/Password/i.test(name)) {
      throw new DocumentRejectedError('ENCRYPTED_PDF', 'Password-protected PDFs are not supported');
    }
    throw new DocumentRejectedError('CORRUPT_FILE', 'PDF could not be opened');
  }

  if (isReliablePdfText(pages)) {
    const text = pages.map((page, i) => `--- Page ${i + 1} of ${pageCount} ---\n${page.trim()}`).join('\n\n');
    return { kind: 'pdf', strategy: 'pdf_text', parts: [{ type: 'text', text }], pageCount, notes: [] };
  }

  if (buffer.length > BEDROCK_INLINE_LIMIT_BYTES) {
    throw new DocumentRejectedError('FILE_TOO_LARGE', 'Scanned PDF is too large to send for extraction');
  }
  // Scanned or unreliable text layer: let the model read the pages natively.
  return {
    kind: 'pdf',
    strategy: 'pdf_native',
    parts: [{ type: 'pdf', bytes: new Uint8Array(buffer) }],
    pageCount,
    notes: ['PDF_TEXT_LAYER_UNRELIABLE'],
  };
}
