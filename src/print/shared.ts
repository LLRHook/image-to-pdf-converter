import type { Sheet } from '../core/sheet';
import type { PrintPage } from '../engines/scans/write';

export { maxScanBytes } from '../engines/scans/limits';
export const maxCount = 100;
export const maxInput = 256 * 1024 * 1024;
export const maxStreams = 256 * 1024 * 1024;

export type Prepared = {
  label: string;
  preview: Blob;
  scan: PrintPage;
  inputBytes: number;
  direct: boolean;
};

export type Job =
  | { type: 'samples'; forms: { label: string; pixels: ImageData; preview: Blob }[] }
  | { type: 'prepare'; name: string; buffer: ArrayBuffer }
  | { type: 'print'; scans: PrintPage[]; paper: Sheet };

export type Update =
  | { type: 'error'; label: string }
  | { type: 'ready'; pages: Prepared[] }
  | { type: 'pdf'; output: Blob };
