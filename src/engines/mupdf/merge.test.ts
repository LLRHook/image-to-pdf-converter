import { beforeAll, describe, expect, it, vi } from 'vitest';
import * as mupdf from 'mupdf';
import { blobOf, bytesOf, runEngine, testContext } from '../../core/testing';
import magickEngine from '../magick/engine';
import { initMagick } from '../magick/runtime';
import { encodePng, solidRaster } from '../magick/test-utils';
import { mergePdfs } from './merge';

async function imageToPdfBlob(width: number, height: number, rgba: [number, number, number, number], name: string): Promise<Blob> {
  const png = encodePng(solidRaster(width, height, rgba));
  const { result } = await runEngine(magickEngine, { input: png, name, from: 'png', to: 'pdf' });
  return result.output instanceof Blob ? result.output : blobOf(result.output, 'application/pdf');
}

function inspectMergedPdf(pdfBytes: Uint8Array) {
  const doc = mupdf.Document.openDocument(pdfBytes, 'application/pdf');
  try {
    const pages: { width: number; height: number; centerRgb: [number, number, number] }[] = [];
    for (let i = 0; i < doc.countPages(); i++) {
      const page = doc.loadPage(i);
      const [x0, y0, x1, y1] = page.getBounds();
      const pix = page.toPixmap(mupdf.Matrix.identity, mupdf.ColorSpace.DeviceRGB, false);
      const px = pix.getPixels();
      const cx = Math.floor(pix.getWidth() / 2);
      const cy = Math.floor(pix.getHeight() / 2);
      const o = (cy * pix.getWidth() + cx) * 3;
      pages.push({
        width: Math.round(x1 - x0),
        height: Math.round(y1 - y0),
        centerRgb: [px[o]!, px[o + 1]!, px[o + 2]!],
      });
      pix.destroy();
      page.destroy();
    }
    return pages;
  } finally {
    doc.destroy();
  }
}

beforeAll(async () => {
  await initMagick(testContext());
});

describe('mergePdfs (multi-image -> one PDF)', () => {
  it('drops consumed blobs before serialization and releases unread inputs on failure', async () => {
    const pdf = await imageToPdfBlob(12, 18, [10, 20, 30, 255], 'scan.png');
    const queue = [pdf, pdf, pdf];
    const ctx = testContext();
    const pending: number[] = [];
    ctx.progress = () => pending.push(queue.length);
    const merged = await mergePdfs(queue, ctx);
    expect(pending).toEqual([2, 1, 0]);
    expect(merged.pages).toBe(3);
    const unread = new Blob(['unread']);
    const read = vi.spyOn(unread, 'arrayBuffer');
    const broken = [pdf, new Blob([]), unread];
    await expect(mergePdfs(broken, testContext())).rejects.toThrow('Image 2 produced an empty PDF');
    expect(broken).toEqual([]);
    expect(read).not.toHaveBeenCalled();
  });

  it('skipping batch thumbnails preserves the complete rendered raster and page facts', async () => {
    const input = encodePng(solidRaster(75, 108, [70, 100, 210, 180]));
    const request = { input, name: 'scan.png', from: 'png', to: 'pdf' } as const;
    const normal = await runEngine(magickEngine, request);
    const batch = await runEngine(magickEngine, { ...request, options: { preview: false } });
    expect(normal.ctx.previews).toHaveLength(1);
    expect(batch.ctx.previews).toHaveLength(0);
    expect(batch.ctx.factsSeen).toEqual(normal.ctx.factsSeen);
    const render = (bytes: Uint8Array) => {
      const doc = mupdf.Document.openDocument(bytes, 'application/pdf');
      const page = doc.loadPage(0);
      const pix = page.toPixmap(mupdf.Matrix.identity, mupdf.ColorSpace.DeviceRGB, false);
      try {
        return { bounds: page.getBounds(), rgb: Buffer.from(pix.getPixels()) };
      } finally {
        pix.destroy();
        page.destroy();
        doc.destroy();
      }
    };
    expect(render(batch.bytes)).toEqual(render(normal.bytes));
  });

  it('merges distinct image PDFs in exact order with preserved dimensions, page count and visual fidelity', async () => {
    const redPdf = await imageToPdfBlob(80, 50, [220, 30, 30, 255], 'red.png');
    const greenPdf = await imageToPdfBlob(60, 90, [30, 200, 40, 255], 'green.png');
    const bluePdf = await imageToPdfBlob(100, 60, [30, 50, 220, 255], 'blue.png');

    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const ctx = testContext();
    try {
      const merged = await mergePdfs([redPdf, greenPdf, bluePdf], ctx);
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(merged.ext).toBe('pdf');
      expect(merged.mime).toBe('application/pdf');
      expect(merged.pages).toBe(3);
      expect(ctx.stages).toEqual(['load', 'package']);
      expect(ctx.progressValues).toEqual([1 / 3, 2 / 3, 1]);
      expect(ctx.factsSeen[0]).toEqual({ kind: 'pages', pages: 3, width: 80, height: 50 });

      const bytes = await bytesOf(merged.output);
      expect(Buffer.from(bytes.subarray(0, 5)).toString('latin1')).toBe('%PDF-');
      const pages = inspectMergedPdf(bytes);
      expect(pages).toHaveLength(3);
      expect(pages[0]).toEqual({ width: 80, height: 50, centerRgb: [220, 30, 30] });
      expect(pages[1]).toEqual({ width: 60, height: 90, centerRgb: [30, 200, 40] });
      expect(pages[2]).toEqual({ width: 100, height: 60, centerRgb: [30, 50, 220] });

      // Reversing the input order produces the exact reversed PDF page sequence.
      const revCtx = testContext();
      const reversed = await mergePdfs([bluePdf, redPdf, greenPdf], revCtx);
      const revPages = inspectMergedPdf(await bytesOf(reversed.output));
      expect(revPages).toEqual([
        { width: 100, height: 60, centerRgb: [30, 50, 220] },
        { width: 80, height: 50, centerRgb: [220, 30, 30] },
        { width: 60, height: 90, centerRgb: [30, 200, 40] },
      ]);
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('enforces maxPages and maxOutputBytes limits and rejects empty or invalid inputs', async () => {
    const p1 = await imageToPdfBlob(40, 40, [200, 10, 10, 255], 'a.png');
    const p2 = await imageToPdfBlob(40, 40, [10, 200, 10, 255], 'b.png');
    const p3 = await imageToPdfBlob(40, 40, [10, 10, 200, 255], 'c.png');

    await expect(mergePdfs([], testContext())).rejects.toThrow(/No pages/);
    await expect(mergePdfs([p1, p2, p3], testContext(), { maxPages: 2 })).rejects.toThrow(/limit 2/);
    await expect(mergePdfs([p1, p2], testContext(), { maxOutputBytes: 64 })).rejects.toThrow(/exceeds/);
    await expect(mergePdfs([new Blob([])], testContext())).rejects.toThrow(/empty PDF/);
    await expect(mergePdfs([new Blob(['not a pdf'])], testContext())).rejects.toThrow(/Could not combine|valid PDF/);
  });
});
