import type { PdfPaper } from './types';

const POINTS_PER_MM = 72 / 25.4;
const PAGE_SIZE = {
  a4: [210 * POINTS_PER_MM, 297 * POINTS_PER_MM],
  letter: [612, 792],
} as const;

const MARGIN = 18; // one quarter inch on each side

export type Sheet = Exclude<PdfPaper, 'original'>;

export function placeOnSheet(w: number, h: number, paper: Sheet) {
  if (!(w > 0 && h > 0 && Number.isFinite(w) && Number.isFinite(h))) {
    throw new Error('This image has invalid page dimensions.');
  }
  const [short, long] = PAGE_SIZE[paper];
  const [width, height] = w > h ? [long, short] : [short, long];
  const scale = Math.min((width - 2 * MARGIN) / w, (height - 2 * MARGIN) / h);
  const left = (width - w * scale) / 2;
  const top = (height - h * scale) / 2;
  return { width, height, left, top, scale };
}
