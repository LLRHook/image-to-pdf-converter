/// <reference lib="webworker" />
import { peekSize, sniffImage } from '../engines/magick/sniff';
import { scanFits } from '../engines/scans/limits';
import { compressedScan, type Scan } from '../engines/scans/read';
import { writeScans } from '../engines/scans/write';
import type { Job, Prepared, Update } from './shared';

declare const self: DedicatedWorkerGlobalScope;
const post = (update: Update) => self.postMessage(update);
const makeCanvas = (w: number, h: number) => {
  const c = new OffscreenCanvas(w, h).getContext('2d', { alpha: false, willReadFrequently: true });
  if (!c) throw new Error('Canvas unavailable. Try a current desktop browser.');
  c.fillStyle = '#ffffff';
  c.fillRect(0, 0, w, h);
  return c;
};

async function preview(source: ImageBitmap) {
  const scale = Math.min(1, 860 / Math.max(source.width, source.height));
  const w = Math.max(1, Math.round(source.width * scale));
  const h = Math.max(1, Math.round(source.height * scale));
  const c = makeCanvas(w, h);
  c.drawImage(source, 0, 0, w, h);
  return c.canvas.convertToBlob();
}

// For files that cannot be placed directly, compress the actual displayed
// RGB pixels, row by row, with PNG filter 0. No JPEG generation loss. Pull
// one strip at a time so the compressed stream can apply backpressure.
async function pixels(source: ImageBitmap | ImageData): Promise<Scan> {
  const { width, height } = source;
  const c = 'data' in source ? null : makeCanvas(width, Math.min(height, 64));
  let y = 0;
  const rows = new ReadableStream<Uint8Array<ArrayBuffer>>({
    pull(controller) {
      const n = Math.min(64, height - y);
      let rgba;
      if ('data' in source) {
        rgba = source.data.subarray(y * width * 4, (y + n) * width * 4);
      } else {
        c!.fillRect(0, 0, width, n);
        c!.drawImage(source, 0, y, width, n, 0, 0, width, n);
        rgba = c!.getImageData(0, 0, width, n).data;
      }
      const out = new Uint8Array((1 + width * 3) * n);
      let offset = 0;
      for (let row = 0, i = 0; row < n; row++) {
        offset++; // PNG predictor byte
        for (let x = 0; x < width; x++, i += 4) {
          out[offset++] = rgba[i]!;
          out[offset++] = rgba[i + 1]!;
          out[offset++] = rgba[i + 2]!;
        }
      }
      controller.enqueue(out);
      y += n;
      if (y === height) controller.close();
    },
  });
  const stream = await new Response(rows.pipeThrough(new CompressionStream('deflate'))).blob();
  return { width, height, colors: 3, stream, encoding: 'png' };
}

function checkPng(bytes: Uint8Array) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
  for (let p = 8; p + 12 <= bytes.length;) {
    if (view.getUint32(p + 4) === 0x6163544c) throw new Error('Animated PNGs need the full converter.');
    p += view.getUint32(p) + 12;
  }
}

async function prepare(label: string, buffer: ArrayBuffer): Promise<Prepared> {
  const bytes = new Uint8Array(buffer);
  const format = sniffImage(bytes);
  if (format !== 'jpg' && format !== 'png') throw new Error('Use a still JPEG or PNG.');
  if (format === 'png') checkPng(bytes);
  const size = peekSize(bytes, format);
  if (!size?.width || !size.height) throw new Error('Could not read image dimensions.');
  if (!scanFits(size.width, size.height)) {
    throw new Error('Limit each scan to 24 megapixels and 16,384 pixels on each side.');
  }
  // Take a snapshot now. Replacing the source file must not change the PDF.
  const image = new Blob([bytes], { type: format === 'png' ? 'image/png' : 'image/jpeg' });
  const direct = compressedScan(image, bytes);
  const inputBytes = buffer.byteLength;
  // In WebKit file tabs a blob worker may have no canvas and no permission
  // to decode local blobs. Validate the original in its display preview.
  if (typeof OffscreenCanvas !== 'function') {
    if (!direct) throw new Error('This image needs a browser with offscreen drawing. Try the full converter.');
    return { label, inputBytes, preview: image, scan: direct, direct: true };
  }
  const bitmap = await createImageBitmap(image);
  try {
    if (bitmap.width * bitmap.height !== size.width * size.height) throw new Error('Image dimensions changed during decoding.');
    const original = direct && bitmap.width === direct.width && bitmap.height === direct.height ? direct : null;
    return {
      label, inputBytes, preview: await preview(bitmap),
      scan: original ?? await pixels(bitmap), direct: !!original,
    };
  } finally {
    bitmap.close();
  }
}

self.onmessage = async ({ data: job }: MessageEvent<Job>) => {
  try {
    if (job.type === 'print') {
      post({ type: 'pdf', output: writeScans(job.scans, job.paper) });
      return;
    }
    const pages: Prepared[] = [];
    if (job.type === 'samples') {
      for (const form of job.forms) {
        pages.push({ label: form.label, inputBytes: 0, preview: form.preview, scan: await pixels(form.pixels), direct: false });
      }
    } else {
      pages.push(await prepare(job.name, job.buffer));
    }
    post({ type: 'ready', pages });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Could not prepare the pages.';
    post({ type: 'error', label: message });
  }
};
