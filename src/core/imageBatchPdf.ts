/**
 * Ordered multi-image -> ONE PDF pipeline.
 *
 * Multi-image A4 and Letter jobs first try placing compatible compressed
 * streams into the PDF in one job-scoped worker. The regular path processes
 * images strictly sequentially through the existing per-hop worker
 * runner (`runRoute`, so every image gets a fresh network-jailed worker that
 * terminates immediately afterwards), then combines the resulting single-image
 * PDFs in exact order inside one fresh MuPDF merge worker (`worker.ts`).
 *
 * No engine code or wasm is ever imported on the main thread.
 */
import { now } from './clock';
import { FORMATS, formatInfo, outputName, type FormatId } from './formats';
import { routesFrom } from './registry';
import { runRoute, spawnEngineWorker, type RunHandle } from './runner';
import { fmtBytes } from './structure/util';
import { EngineUnsupportedError, type FromWorker, type PdfPaper, type ToWorker } from './types';

export const BATCH_PDF_LIMITS = {
  /** Maximum number of images combined in one PDF batch. */
  maxFiles: 100,
  /** Maximum cumulative input size across all queued images. */
  maxTotalInputBytes: 256 * 1024 * 1024,
  /** Maximum cumulative intermediate PDF bytes before merging. */
  maxIntermediateBytes: 512 * 1024 * 1024,
  /** Maximum total pages in the combined PDF (matches MuPDF MAX_PAGES). */
  maxTotalPages: 500,
} as const;

export interface BatchPdfLimits {
  maxFiles: number;
  maxTotalInputBytes: number;
  maxIntermediateBytes: number;
  maxTotalPages: number;
}

export interface BatchImageInput {
  id: string;
  file: Blob;
  name: string;
  format: FormatId | undefined;
}

export interface BatchPdfResult {
  blob: Blob;
  name: string;
  format: 'pdf';
  mime: string;
  ext: 'pdf';
  imageCount: number;
  preservedStreams?: boolean;
  pages: number;
}

export type BatchPdfEvent =
  | { type: 'scan-check'; value: number; at: number }
  | { type: 'item-start'; index: number; total: number; name: string; at: number }
  | { type: 'item-asset'; index: number; loaded: number; total: number | null; at: number }
  | { type: 'item-done'; index: number; total: number; size: number; at: number }
  | { type: 'merge-start'; total: number; at: number }
  | { type: 'merge-asset'; loaded: number; total: number | null; at: number }
  | { type: 'merge-progress'; value: number; at: number }
  | { type: 'done'; result: BatchPdfResult; at: number }
  | { type: 'error'; index?: number; message: string; at: number }
  | { type: 'cancelled'; at: number };

export interface BatchPdfHandle {
  done: Promise<BatchPdfResult>;
  cancel(): void;
}

/** Image formats that have a planned route to PDF in the current registry. */
export function pdfCompatibleImageFormats(): FormatId[] {
  return FORMATS.filter((f) => f.family === 'image' && routesFrom(f.id).has('pdf')).map((f) => f.id);
}

/** True iff `format` is an image format that can be converted into PDF pages. */
export function canConvertImageToPdf(format: FormatId | undefined): format is FormatId {
  return Boolean(format && formatInfo(format).family === 'image' && routesFrom(format).has('pdf'));
}

/** Human-readable list of supported image formats for UI labels and errors. */
export function supportedBatchImageLabels(): string {
  return pdfCompatibleImageFormats()
    .map((id) => formatInfo(id).label)
    .join(' · ');
}

/** Reorder an item cleanly without mutating the input array. */
export function moveBatchItem<T>(items: readonly T[], from: number, to: number): T[] {
  if (from === to || from < 0 || to < 0 || from >= items.length || to >= items.length) return [...items];
  const next = [...items];
  const [moved] = next.splice(from, 1);
  next.splice(to, 0, moved!);
  return next;
}

/** Check limits using file metadata alone, before inspecting even the first header. */
export function batchSizeError(
  items: readonly { file: Blob }[],
  limits: Partial<BatchPdfLimits> = {},
): string | null {
  const lim = { ...BATCH_PDF_LIMITS, ...limits };
  if (items.length === 0) return 'Add at least one image to create a PDF.';
  if (items.length > lim.maxFiles) {
    return `You selected ${items.length} images; the limit for one PDF is ${lim.maxFiles} images.`;
  }
  if (items.reduce((sum, item) => sum + item.file.size, 0) > lim.maxTotalInputBytes) {
    return `The selected images add up to more than ${fmtBytes(lim.maxTotalInputBytes)}. Remove some images or split them into smaller PDFs.`;
  }
  return null;
}

/** Upfront validation before spawning any conversion worker or downloading wasm. */
export function validateImageBatch(
  items: readonly BatchImageInput[],
  limits: Partial<BatchPdfLimits> = {},
): string | null {
  const sizeError = batchSizeError(items, limits);
  if (sizeError) return sizeError;
  for (const item of items) {
    if (!item.format) {
      return `"${item.name}" could not be identified as an image. Supported formats: ${supportedBatchImageLabels()}.`;
    }
    if (!canConvertImageToPdf(item.format)) {
      return `"${item.name}" (${formatInfo(item.format).label}) is not a supported image format for PDF combining. Supported formats: ${supportedBatchImageLabels()}.`;
    }
    if (item.file.size === 0) return `"${item.name}" is empty.`;
  }
  return null;
}

export function runImageBatchToPdf(
  items: readonly BatchImageInput[],
  onEvent: (e: BatchPdfEvent) => void,
  options: {
    outputFileName?: string;
    paper?: PdfPaper;
    limits?: Partial<BatchPdfLimits>;
  } = {},
): BatchPdfHandle {
  const lim = { ...BATCH_PDF_LIMITS, ...options.limits };
  const paper = options.paper ?? 'original';
  let cancelled = false;
  let settled = false;
  let activeRun: RunHandle | null = null;
  let cancelMerge: (() => void) | null = null;
  const pdfs: Blob[] = [];

  const mergeInWorker = (inputs: Blob[], direct = false): Promise<{ blob: Blob; pages: number }> =>
    new Promise((resolve, reject) => {
      if (cancelled) {
        reject(new Error('Cancelled'));
        return;
      }
      const w = spawnEngineWorker(direct ? 'engine:scans' : 'engine:mupdf-merge');
      let ended = false;
      let pages = inputs.length;
      const finish = () => {
        if (ended) return;
        ended = true;
        w.terminate();
        cancelMerge = null;
      };
      cancelMerge = () => {
        finish();
        reject(new Error('Cancelled'));
      };
      if (direct) onEvent({ type: 'scan-check', value: 0, at: now() });
      else onEvent({ type: 'merge-start', total: inputs.length, at: now() });
      if (cancelled) return;
      w.onmessage = (e: MessageEvent<FromWorker>) => {
        if (ended || cancelled) return;
        const m = e.data;
        if (m.type === 'done') {
          finish();
          resolve({ blob: m.result.output, pages });
        } else if (m.type === 'error') {
          finish();
          reject(direct && m.code === 'unsupported' ? new EngineUnsupportedError(m.message) : new Error(m.message));
        } else if (m.type === 'asset') {
          onEvent({ type: 'merge-asset', loaded: m.loaded, total: m.total, at: m.at });
        } else if (m.type === 'progress') {
          onEvent({ type: direct ? 'scan-check' : 'merge-progress', value: m.value, at: m.at });
        } else if (m.type === 'facts' && m.facts.kind === 'pages') {
          pages = m.facts.pages;
        }
      };
      w.onerror = (e) => {
        if (ended || cancelled) return;
        finish();
        reject(new Error(e.message || 'PDF merge worker crashed'));
      };
      w.onmessageerror = () => {
        if (ended || cancelled) return;
        finish();
        reject(new Error('PDF merge message could not be transferred'));
      };
      const msg: ToWorker = {
        type: direct ? 'scan-pdf' : 'merge-pdf',
        job: { inputs, paper, maxPages: lim.maxTotalPages, maxOutputBytes: lim.maxIntermediateBytes },
      };
      try {
        // postMessage takes a structured clone synchronously. The original
        // image snapshot stays available for an unsupported scan fallback.
        w.postMessage(msg);
        inputs.length = 0;
      } catch (err) {
        finish();
        reject(err);
      }
    });

  const done = (async (): Promise<BatchPdfResult> => {
    const snapshot = items.map((it) => ({ ...it }));
    const validationError = validateImageBatch(snapshot, lim);
    if (validationError) {
      settled = true;
      onEvent({ type: 'error', message: validationError, at: now() });
      throw new Error(validationError);
    }

    const pdfMime = formatInfo('pdf').mime;
    const outName =
      options.outputFileName ?? (snapshot.length === 1 ? outputName(snapshot[0]!.name, 'pdf') : 'images.pdf');

    function finish(blob: Blob, pages: number, direct = false): BatchPdfResult {
      const result: BatchPdfResult = {
        blob,
        name: outName,
        format: 'pdf',
        mime: pdfMime,
        ext: 'pdf',
        imageCount: snapshot.length,
        ...(direct && { preservedStreams: true }),
        pages,
      };
      settled = true;
      onEvent({ type: 'done', result, at: now() });
      return result;
    }

    if (paper !== 'original' && snapshot.length > 1 && snapshot.length <= lim.maxTotalPages &&
        snapshot.every(({ format }) => format === 'jpg' || format === 'png')) {
      try {
        const combined = await mergeInWorker(snapshot.map(item => item.file), true);
        if (cancelled) throw new Error('Cancelled');
        return finish(combined.blob, combined.pages, true);
      } catch (err) {
        if (cancelled) throw err;
        if (!(err instanceof EngineUnsupportedError)) {
          const message = err instanceof Error ? err.message : String(err);
          settled = true;
          onEvent({ type: 'error', message, at: now() });
          throw err;
        }
        // A profile, alpha channel, orientation, unsupported decoder or
        // other special case needs the original per-file conversion route.
      }
    }

    let intermediateBytes = 0;
    let totalEstimatedPages = 0;

    for (let i = 0; i < snapshot.length; i++) {
      if (cancelled) throw new Error('Cancelled');
      const item = snapshot[i]!;
      const route = routesFrom(item.format!).get('pdf');
      if (!route) {
        const msg = `"${item.name}" cannot be converted to PDF.`;
        settled = true;
        onEvent({ type: 'error', index: i, message: msg, at: now() });
        throw new Error(msg);
      }

      onEvent({ type: 'item-start', index: i, total: snapshot.length, name: item.name, at: now() });
      if (cancelled) throw new Error('Cancelled');

      let itemFrames = 1;
      const handle = runRoute(
        route, item.file, item.name,
        (ev) => {
          if (cancelled) return;
          if (ev.type === 'asset') {
            onEvent({ type: 'item-asset', index: i, loaded: ev.loaded, total: ev.total, at: ev.at });
          } else if (ev.type === 'facts' && ev.facts.kind === 'raster' && ev.facts.frames) {
            itemFrames = ev.facts.frames;
          }
        },
        { options: { preview: false } },
      );
      activeRun = handle;
      let res;
      try {
        // runRoute.cancel already rejects done. Racing every item against one
        // pending promise would keep the completed results alive through merge.
        res = await handle.done;
      } catch (err) {
        activeRun = null;
        if (cancelled) throw err;
        const msg = `${item.name}: ${err instanceof Error ? err.message : String(err)}`;
        pdfs.length = 0;
        settled = true;
        onEvent({ type: 'error', index: i, message: msg, at: now() });
        throw new Error(msg);
      }
      activeRun = null;
      if (cancelled) throw new Error('Cancelled');

      totalEstimatedPages += itemFrames;
      if (totalEstimatedPages > lim.maxTotalPages) {
        const msg = `Combined PDF would exceed ${lim.maxTotalPages} pages (limit ${lim.maxTotalPages}). Split the batch into smaller groups.`;
        pdfs.length = 0;
        settled = true;
        onEvent({ type: 'error', index: i, message: msg, at: now() });
        throw new Error(msg);
      }

      intermediateBytes += res.blob.size;
      if (intermediateBytes > lim.maxIntermediateBytes) {
        const msg = `The converted images exceed ${fmtBytes(lim.maxIntermediateBytes)}. Try fewer or smaller images.`;
        pdfs.length = 0;
        settled = true;
        onEvent({ type: 'error', index: i, message: msg, at: now() });
        throw new Error(msg);
      }

      pdfs.push(res.blob);
      onEvent({ type: 'item-done', index: i, total: snapshot.length, size: res.blob.size, at: now() });
    }

    if (cancelled) throw new Error('Cancelled');

    let finalBlob: Blob;
    let pages: number;
    if (pdfs.length === 1 && paper === 'original') {
      finalBlob = new Blob([pdfs[0]!], { type: pdfMime });
      pages = totalEstimatedPages;
      pdfs.length = 0;
    } else {
      let merged: { blob: Blob; pages: number };
      try {
        merged = await mergeInWorker(pdfs);
      } catch (err) {
        pdfs.length = 0;
        if (cancelled) throw err;
        const msg = err instanceof Error ? err.message : String(err);
        settled = true;
        onEvent({ type: 'error', message: msg, at: now() });
        throw new Error(msg);
      }
      if (cancelled) throw new Error('Cancelled');
      finalBlob = new Blob([merged.blob], { type: pdfMime });
      pages = merged.pages;
    }

    return finish(finalBlob, pages);
  })();

  return {
    done,
    cancel() {
      if (cancelled || settled) return;
      cancelled = true;
      settled = true;
      activeRun?.cancel();
      activeRun = null;
      cancelMerge?.();
      pdfs.length = 0;
      onEvent({ type: 'cancelled', at: now() });
    },
  };
}
