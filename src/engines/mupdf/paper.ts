import type { PdfPaper } from '../../core/types';
import type { Mupdf } from './runtime';

const POINTS_PER_MM = 72 / 25.4;
const PAGE_SIZE = {
  a4: [210 * POINTS_PER_MM, 297 * POINTS_PER_MM],
  letter: [612, 792],
} as const;

const MARGIN = 18; // one quarter inch on each side
type Document = InstanceType<Mupdf['PDFDocument']>;
type Page = InstanceType<Mupdf['PDFPage']>;

// Place the original PDF content inside the sheet. A content stream before
// and after the existing streams changes geometry without decoding any pixels.
export function fitPage(
  mupdf: Mupdf,
  out: Document,
  index: number,
  source: Page,
  paper: Exclude<PdfPaper, 'original'>,
) {
  const [x0, y0, x1, y1] = source.getBounds();
  const w = x1 - x0;
  const h = y1 - y0;
  if (!(w > 0 && h > 0 && Number.isFinite(w) && Number.isFinite(h))) {
    throw new Error('This image has invalid page dimensions.');
  }
  const [short, long] = PAGE_SIZE[paper];
  const [width, height] = w > h ? [long, short] : [short, long];
  const scale = Math.min((width - 2 * MARGIN) / w, (height - 2 * MARGIN) / h);
  const left = (width - w * scale) / 2;
  const top = (height - h * scale) / 2;

  // Convert from source PDF coordinates through MuPDF's top-left page
  // coordinates (including any rotation) and back to bottom-left PDF points.
  const matrix = mupdf.Matrix.concat(source.getTransform(), [
    scale, 0, 0, -scale, left - x0 * scale, height - top + y0 * scale,
  ]);
  // PDF numbers cannot use scientific notation.
  const numbers = (parts: number[]) => parts.map(v => v.toFixed(8)).join(' ');
  const clip = numbers([left, top, w * scale, h * scale]);
  const prefix = 'q\n' + clip + ' re W n\n' + numbers(matrix) + ' cm\n';

  const page = out.findPage(index);
  const original = page.get('Contents');
  const contents = out.newArray();
  try {
    function stream(text: string) {
      const value = out.addStream(text, {});
      try {
        contents.push(value);
      } finally {
        value.destroy();
      }
    }
    stream(prefix);
    if (original.isArray()) {
      for (let i = 0; i < original.length; i++) {
        const part = original.get(i);
        try {
          contents.push(part);
        } finally {
          part.destroy();
        }
      }
    } else {
      contents.push(original);
    }
    stream('\nQ\n');
    page.put('Contents', contents);
    const box = page.put('MediaBox', [0, 0, width, height]);
    try {
      page.put('CropBox', box);
    } finally {
      box.destroy();
    }
    page.put('Rotate', 0).destroy();
    for (const key of ['UserUnit', 'TrimBox', 'BleedBox', 'ArtBox']) page.delete(key);
    return { width, height };
  } finally {
    original.destroy();
    contents.destroy();
    page.destroy();
  }
}
