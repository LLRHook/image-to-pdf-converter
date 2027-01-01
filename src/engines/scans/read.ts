import { maxScanBytes, scanFits } from './limits';

/**
 * A conservative subset of JPEG and PNG can go straight into a PDF image
 * stream. Anything else belongs to the full converter. Never guess at color,
 * transparency, metadata, extra frames or orientation.
 */
export type Scan = {
  width: number;
  height: number;
  colors: 1 | 3;
  encoding: 'jpeg' | 'png';
  stream: Blob;
};

// Baseline 8-bit JFIF only. One scan, no thumbnails, comments, EXIF, ICC,
// Adobe transform, appended data or additional images. The whole stream goes
// through DCTDecode unchanged, including all original quantization tables.
function jpeg(file: Blob, b: Uint8Array): Scan | null {
  if (b[2] !== 255 || b[3] !== 224 || b[4] !== 0 || b[5] !== 16 ||
      ![74, 70, 73, 70, 0, 1].every((v, i) => b[6 + i] === v) ||
      b[18] !== 0 || b[19] !== 0) return null;
  const view = new DataView(b.buffer, b.byteOffset, b.length);
  let width = 0, height = 0, colors: 1 | 3 | undefined;
  let quantization = false, huffman = false;
  for (let i = 20; i + 4 <= b.length;) {
    if (b[i] !== 255) return null;
    const marker = b[i + 1];
    const length = view.getUint16(i + 2);
    const end = i + 2 + length;
    if (length < 2 || end > b.length) return null;
    if (marker === 0xc0) {
      const n = b[i + 9];
      if (colors || (n !== 1 && n !== 3) || length !== 8 + 3 * n || b[i + 4] !== 8) return null;
      colors = n;
      height = view.getUint16(i + 5);
      width = view.getUint16(i + 7);
      if (!scanFits(width, height)) return null;
      for (let k = 0; k < n; k++) if (b[i + 10 + k * 3] !== k + 1) return null;
    } else if (marker === 0xdb) {
      quantization = true;
    } else if (marker === 0xc4) {
      huffman = true;
    } else if (marker === 0xda) {
      if (!colors || !quantization || !huffman || b[i + 4] !== colors ||
          length !== 6 + 2 * colors || b[end - 3] !== 0 || b[end - 2] !== 63 || b[end - 1] !== 0) return null;
      for (let k = 0; k < colors; k++) if (b[i + 5 + k * 2] !== k + 1) return null;
      for (let p = end; p < b.length; ) {
        const start = b.indexOf(255, p);
        if (start < 0) return null;
        const next = b[start + 1];
        if (next === 0xd9 && start > end && start + 2 === b.length) {
          return { width, height, colors, encoding: 'jpeg', stream: file };
        }
        if (next !== 0 && !(next !== undefined && next >= 0xd0 && next <= 0xd7)) return null;
        p = start + 2;
      }
      return null;
    } else if (marker !== 0xdd || length !== 4) return null;
    i = end;
  }
  return null;
}

const crcTable = Uint32Array.from({ length: 256 }, (_, n) => {
  for (let bit = 0; bit < 8; bit++) n = (n & 1 ? 0xedb88320 : 0) ^ (n >>> 1);
  return n;
});

// Contiguous IDAT chunks form a single zlib stream. Its row filter bytes
// are exactly what the PDF PNG predictor consumes. Exclude ancillary data.
function png(file: Blob, b: Uint8Array): Scan | null {
  if (![137, 80, 78, 71, 13, 10, 26, 10].every((v, i) => b[i] === v)) return null;
  const view = new DataView(b.buffer, b.byteOffset, b.length);
  let width = 0, height = 0, colors: 1 | 3 | undefined;
  const parts: Blob[] = [];
  let ended = false;
  for (let p = 8; p + 12 <= b.length;) {
    const size = view.getUint32(p);
    const data = p + 8;
    const end = data + size;
    if (end + 4 > b.length) return null;
    const type = String.fromCharCode(b[p + 4]!, b[p + 5]!, b[p + 6]!, b[p + 7]!);
    let crc = 0xffffffff;
    for (let i = p + 4; i < end; i++) crc = crcTable[(crc ^ b[i]!) & 255]! ^ (crc >>> 8);
    if (((crc ^ 0xffffffff) >>> 0) !== view.getUint32(end)) return null;
    if (p === 8) {
      if (type !== 'IHDR' || size !== 13 || b[data + 8] !== 8 || b[data + 10] || b[data + 11] || b[data + 12]) return null;
      width = view.getUint32(data);
      height = view.getUint32(data + 4);
      const mode = b[data + 9];
      if (!scanFits(width, height) || (mode !== 0 && mode !== 2)) return null;
      colors = mode === 0 ? 1 : 3;
    } else if (type === 'IDAT') {
      if (ended || parts.length >= 8192) return null;
      if (size) parts.push(file.slice(data, end));
    } else if (type === 'IEND') {
      if (size || !colors || !parts.length || end + 4 !== b.length) return null;
      return { width, height, colors, encoding: 'png', stream: new Blob(parts) };
    } else {
      if (parts.length) ended = true;
      if (!['pHYs', 'tEXt', 'tIME'].includes(type)) return null;
    }
    p = end + 4;
  }
  return null;
}

// The caller must verify the dimensions by decoding the source before use.
export function compressedScan(file: Blob, bytes: Uint8Array): Scan | null {
  if (file.size > maxScanBytes) return null;
  return bytes[0] === 255 && bytes[1] === 216 ? jpeg(file, bytes) : png(file, bytes);
}

// Only call inside a worker. Close the decoded bitmap before opening the
// next one. The PDF uses the compressed stream, never the bitmap's pixels.
export async function readScan(file: Blob): Promise<Scan | null> {
  if (file.size > maxScanBytes || typeof createImageBitmap !== 'function') return null;
  const bytes = new Uint8Array(await file.arrayBuffer());
  const scan = compressedScan(file, bytes);
  if (!scan) return null;
  try {
    const bitmap = await createImageBitmap(file);
    try {
      return bitmap.width === scan.width && bitmap.height === scan.height ? scan : null;
    } finally {
      bitmap.close();
    }
  } catch {
    return null;
  }
}
