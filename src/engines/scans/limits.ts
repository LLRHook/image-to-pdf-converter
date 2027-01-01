export const maxScanBytes = 32 * 1024 * 1024;
export const maxSide = 16384;
export const maxPixels = 24_000_000;

export function scanFits(w: number, h: number) {
  return w > 0 && h > 0 && Math.max(w, h) <= maxSide && w * h <= maxPixels;
}
