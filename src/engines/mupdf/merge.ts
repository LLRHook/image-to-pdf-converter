/**
 * Lossless sequential PDF merger built on MuPDF's `PDFDocument.graftPage`.
 * Runs inside the network-jailed worker (`src/core/worker.ts`) and loads
 * `mupdf-wasm.wasm` lazily via `ctx.fetchAsset`.
 */
import { formatInfo } from '../../core/formats';
import { fmtBytes } from '../../core/structure/util';
import type { ConvertResult, EngineContext, PdfPaper } from '../../core/types';
import { fitPage } from './paper';
import { MAX_OUTPUT_BYTES, MAX_PAGES } from './meta';
import { STORE_FLUSH_INTERVAL, flushStore, loadMupdf, type Mupdf } from './runtime';

export interface MergePdfLimits {
  paper?: PdfPaper;
  maxPages?: number;
  maxOutputBytes?: number;
}

export interface MergePdfResult extends ConvertResult {
  pages: number;
}

const userError = (msg: string) => Object.assign(new Error(msg), { userFacing: true });

function explainMergeError(err: unknown): Error {
  if (err instanceof Error && (err as Error & { userFacing?: boolean }).userFacing) return err;
  const raw = err instanceof Error ? err.message : String(err);
  if (/out of memory|memory access|OOM|Aborted|allocation/i.test(raw)) {
    return new Error('These images are too large to combine into one PDF in the browser. Try fewer or smaller images.');
  }
  return new Error(`Could not combine pages into one PDF: ${raw.replace(/^Error:\s*/, '')}`);
}

/** Consumes the worker's private structured clone, releasing each PDF as it is read. */
export async function mergePdfs(
  inputs: Blob[],
  ctx: EngineContext,
  limits: MergePdfLimits = {},
): Promise<MergePdfResult> {
  if (inputs.length === 0) throw userError('No pages were provided to combine into a PDF.');
  const paper = limits.paper ?? 'original';
  const maxPages = limits.maxPages ?? MAX_PAGES;
  const maxOutputBytes = limits.maxOutputBytes ?? MAX_OUTPUT_BYTES;

  const total = inputs.length;
  let mupdf: Mupdf | undefined;
  let out: InstanceType<Mupdf['PDFDocument']> | undefined;
  let saveBuf: InstanceType<Mupdf['Buffer']> | undefined;
  let totalPages = 0;
  let firstWidth: number | undefined;
  let firstHeight: number | undefined;

  try {
    ctx.stage('load');
    mupdf = await loadMupdf(ctx);
    ctx.stage('package');
    out = new mupdf.PDFDocument();
    for (let i = 0; i < total; i++) {
      let bytes: Uint8Array | null = new Uint8Array(await inputs.shift()!.arrayBuffer());
      if (bytes.byteLength === 0) throw userError(`Image ${i + 1} produced an empty PDF page.`);
      let src: InstanceType<Mupdf['Document']> | undefined;
      try {
        src = mupdf.Document.openDocument(bytes, 'application/pdf');
        bytes = null;
        if (!src.isPDF()) throw userError(`Image ${i + 1} did not produce a valid PDF.`);
        const srcPdf: InstanceType<Mupdf['PDFDocument']> = src.asPDF()!;
        const count = srcPdf.countPages();
        if (count < 1) throw userError(`Image ${i + 1} produced a PDF with no pages.`);
        if (totalPages + count > maxPages) {
          throw userError(
            `Combined PDF would have more than ${maxPages} pages (limit ${maxPages}). Split the batch into smaller groups.`,
          );
        }
        for (let p = 0; p < count; p++) {
          out.graftPage(-1, srcPdf, p);
          if (paper !== 'original' || firstWidth === undefined) {
            const page = srcPdf.loadPage(p);
            try {
              if (paper === 'original') {
                const [x0, y0, x1, y1] = page.getBounds();
                firstWidth = Math.round(x1 - x0);
                firstHeight = Math.round(y1 - y0);
              } else {
                const size = fitPage(mupdf, out, totalPages, page, paper);
                firstWidth ??= Math.round(size.width);
                firstHeight ??= Math.round(size.height);
              }
            } finally {
              page.destroy();
            }
          }
          totalPages++;
        }
      } finally {
        try {
          src?.destroy();
        } catch {
          /* never mask the original error if wasm trapped */
        }
      }
      if ((i + 1) % STORE_FLUSH_INTERVAL === 0) flushStore(mupdf);
      ctx.progress((i + 1) / total);
    }

    saveBuf = out.saveToBuffer('compress');
    const view = saveBuf.asUint8Array();
    if (view.byteLength === 0) throw userError('Combining produced an empty PDF.');
    if (view.byteLength > maxOutputBytes) {
      throw userError(`The combined PDF exceeds ${fmtBytes(maxOutputBytes)}. Try fewer or smaller images.`);
    }
    const output = new Blob([view as Uint8Array<ArrayBuffer>], { type: formatInfo('pdf').mime });
    ctx.facts({ kind: 'pages', pages: totalPages, width: firstWidth, height: firstHeight });
    return { output, ext: 'pdf', mime: formatInfo('pdf').mime, pages: totalPages };
  } catch (err) {
    throw explainMergeError(err);
  } finally {
    inputs.length = 0;
    try {
      saveBuf?.destroy();
    } catch {
      /* ignore cleanup errors after trap */
    }
    try {
      out?.destroy();
    } catch {
      /* ignore cleanup errors after trap */
    }
    try {
      if (mupdf) flushStore(mupdf);
    } catch {
      /* ignore cleanup errors after trap */
    }
  }
}
