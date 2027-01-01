import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  batchSizeError,
  canConvertImageToPdf,
  moveBatchItem,
  pdfCompatibleImageFormats,
  runImageBatchToPdf,
  supportedBatchImageLabels,
  validateImageBatch,
  type BatchImageInput,
  type BatchPdfEvent,
} from './imageBatchPdf';
import type { FromWorker, ToWorker } from './types';

class FakeBatchWorker {
  static instances: FakeBatchWorker[] = [];
  static liveCount = 0;
  static maxLiveCount = 0;
  static onSpawn: ((w: FakeBatchWorker) => void) | null = null;

  onmessage: ((e: MessageEvent<FromWorker>) => void) | null = null;
  onerror: ((e: ErrorEvent) => void) | null = null;
  onmessageerror: ((e: MessageEvent) => void) | null = null;
  posted: ToWorker[] = [];
  senderInputs?: Blob[];
  terminated = false;

  constructor(
    readonly url: URL | string,
    readonly opts?: WorkerOptions,
  ) {
    FakeBatchWorker.instances.push(this);
    FakeBatchWorker.liveCount++;
    if (FakeBatchWorker.liveCount > FakeBatchWorker.maxLiveCount) {
      FakeBatchWorker.maxLiveCount = FakeBatchWorker.liveCount;
    }
    FakeBatchWorker.onSpawn?.(this);
  }

  postMessage(msg: ToWorker) {
    if (msg.type === 'merge-pdf') this.senderInputs = msg.job.inputs;
    this.posted.push(structuredClone(msg));
  }

  terminate() {
    if (!this.terminated) {
      this.terminated = true;
      FakeBatchWorker.liveCount--;
    }
  }

  emit(data: FromWorker) {
    this.onmessage?.({ data } as MessageEvent<FromWorker>);
  }
}

const img = (id: string, name: string, format: BatchImageInput['format'] = 'png', size = 100): BatchImageInput => ({
  id,
  name,
  format,
  file: new Blob([new Uint8Array(size)]),
});

describe('imageBatchPdf helpers and validation', () => {
  it('lists every image format with a PDF route and excludes non-images', () => {
    const fmts = pdfCompatibleImageFormats();
    expect(fmts).toContain('png');
    expect(fmts).toContain('jpg');
    expect(fmts).toContain('webp');
    expect(fmts).toContain('svg');
    expect(fmts).toContain('heic');
    expect(fmts).not.toContain('pdf');
    expect(fmts).not.toContain('csv');
    expect(canConvertImageToPdf('png')).toBe(true);
    expect(canConvertImageToPdf('svg')).toBe(true);
    expect(canConvertImageToPdf('csv')).toBe(false);
    expect(canConvertImageToPdf(undefined)).toBe(false);
    expect(supportedBatchImageLabels()).toContain('PNG');
    expect(supportedBatchImageLabels()).toContain('SVG');
  });

  it('reorders items immutably without corrupting bounds', () => {
    const a = ['p1', 'p2', 'p3'];
    expect(moveBatchItem(a, 2, 0)).toEqual(['p3', 'p1', 'p2']);
    expect(moveBatchItem(a, 0, 1)).toEqual(['p2', 'p1', 'p3']);
    expect(moveBatchItem(a, 0, -1)).toEqual(a);
    expect(moveBatchItem(a, 2, 3)).toEqual(a);
    expect(a).toEqual(['p1', 'p2', 'p3']);
  });

  it('validates count, total size, empty files, and unsupported formats upfront', () => {
    const unchecked = [{ file: new Blob(['abc']) }, { file: new Blob(['def']) }];
    expect(batchSizeError(unchecked, { maxFiles: 2, maxTotalInputBytes: 6 })).toBeNull();
    expect(batchSizeError(unchecked, { maxTotalInputBytes: 5 })).toMatch(/more than 5 B/);
    expect(validateImageBatch([])).toMatch(/at least one image/);
    expect(validateImageBatch([img('1', 'a.png'), img('2', 'b.png')], { maxFiles: 1 })).toMatch(/limit for one PDF is 1/);
    expect(validateImageBatch([img('1', 'a.png', 'png', 200), img('2', 'b.png', 'png', 200)], { maxTotalInputBytes: 300 })).toMatch(/more than 300 B/);
    expect(validateImageBatch([img('1', 'empty.png', 'png', 0)])).toMatch(/empty/);
    expect(validateImageBatch([img('1', 'notes.txt', 'txt')])).toMatch(/not a supported image format/);
    expect(validateImageBatch([{ id: '1', name: 'mystery', format: undefined, file: new Blob([new Uint8Array(10)]) }])).toMatch(/could not be identified/);
    expect(validateImageBatch([img('1', 'a.png', 'png', 50), img('2', 'b.svg', 'svg', 50)])).toBeNull();
  });
});

describe('runImageBatchToPdf sequential execution, bounds and cancellation', () => {
  const realWorker = globalThis.Worker;

  beforeEach(() => {
    FakeBatchWorker.instances = [];
    FakeBatchWorker.liveCount = 0;
    FakeBatchWorker.maxLiveCount = 0;
    FakeBatchWorker.onSpawn = null;
    vi.stubGlobal('Worker', FakeBatchWorker as unknown as typeof Worker);
  });

  afterEach(() => {
    vi.stubGlobal('Worker', realWorker);
  });

  it('keeps eligible print jobs in one worker without making intermediate PDFs', async () => {
    const events: BatchPdfEvent[] = [];
    FakeBatchWorker.onSpawn = w => queueMicrotask(() => {
      const msg = w.posted[0]!;
      expect(msg.type).toBe('scan-pdf');
      if (msg.type !== 'scan-pdf') return;
      expect(msg.job.inputs.map(f => f.size)).toEqual([7, 12]);
      expect(msg.job.paper).toBe('letter');
      w.emit({ type: 'progress', value: 0.5, at: 1 });
      w.emit({ type: 'done', result: { output: new Blob(['scans']), ext: 'pdf', mime: 'application/pdf' }, at: 2 });
    });
    const inputs = [img('a', 'a.jpg', 'jpg', 7), img('b', 'b.png', 'png', 12)];
    const result = await runImageBatchToPdf(inputs, e => events.push(e), { paper: 'letter' }).done;
    expect(result).toMatchObject({ name: 'images.pdf', pages: 2, imageCount: 2, preservedStreams: true });
    expect(events.map(e => e.type)).toEqual(['scan-check', 'scan-check', 'done']);
    expect(FakeBatchWorker.instances).toHaveLength(1);
    expect(FakeBatchWorker.liveCount).toBe(0);
  });

  it('reuses every original in order if direct placement declines a batch', async () => {
    const seen: string[] = [];
    FakeBatchWorker.onSpawn = w => queueMicrotask(() => {
      const msg = w.posted[0]!;
      seen.push(msg.type === 'run' ? msg.job.name : msg.type);
      if (msg.type === 'scan-pdf') {
        w.emit({ type: 'error', code: 'unsupported', message: 'profile', at: 1 });
        return;
      }
      w.emit({ type: 'done', result: { output: new Blob(['pages']), ext: 'pdf', mime: 'application/pdf' }, at: 2 });
    });
    const result = await runImageBatchToPdf([img('1', 'b.png'), img('2', 'a.png')], () => {}, { paper: 'a4' }).done;
    expect(seen).toEqual(['scan-pdf', 'b.png', 'a.png', 'merge-pdf']);
    expect(result.preservedStreams).toBeUndefined();
    expect(FakeBatchWorker.maxLiveCount).toBe(1);
    expect(FakeBatchWorker.liveCount).toBe(0);
  });

  it.each(['cancel', 'error'])('stops on %s during direct placement without retrying', async reason => {
    const events: BatchPdfEvent[] = [];
    FakeBatchWorker.onSpawn = w => queueMicrotask(() => {
      if (reason === 'cancel') handle.cancel();
      else w.emit({ type: 'error', message: 'write failed', at: 1 });
    });
    const handle = runImageBatchToPdf([img('1', 'b.png'), img('2', 'a.png')], e => events.push(e), { paper: 'a4' });
    await expect(handle.done).rejects.toThrow(reason === 'cancel' ? 'Cancelled' : 'write failed');
    expect(events.map(e => e.type)).toEqual(['scan-check', reason === 'cancel' ? 'cancelled' : 'error']);
    expect(FakeBatchWorker.instances).toHaveLength(1);
    expect(FakeBatchWorker.liveCount).toBe(0);
  });

  it('processes images strictly sequentially (max 1 live worker), preserves order into merge, and cleans up', async () => {
    FakeBatchWorker.onSpawn = (w) => {
      queueMicrotask(() => {
        const msg = w.posted[0];
        if (!msg) return;
        if (msg.type === 'run') {
          w.emit({ type: 'facts', facts: { kind: 'raster', width: 50, height: 50, frames: 1 } });
          w.emit({
            type: 'done',
            result: { output: new Blob([`pdf:${msg.job.name}`]), ext: 'pdf', mime: 'application/pdf' },
            at: 1,
          });
        } else if (msg.type === 'merge-pdf') {
          w.emit({ type: 'progress', value: 0.5, at: 2 });
          w.emit({ type: 'progress', value: 1, at: 3 });
          w.emit({ type: 'facts', facts: { kind: 'pages', pages: msg.job.inputs.length } });
          w.emit({
            type: 'done',
            result: { output: new Blob(['merged-pdf']), ext: 'pdf', mime: 'application/pdf' },
            at: 4,
          });
        }
      });
    };

    const events: BatchPdfEvent[] = [];
    const handle = runImageBatchToPdf(
      [img('1', 'first.png'), img('2', 'second.jpg', 'jpg'), img('3', 'third.webp', 'webp')],
      (e) => events.push(e),
    );
    const res = await handle.done;

    expect(FakeBatchWorker.maxLiveCount).toBe(1);
    expect(FakeBatchWorker.liveCount).toBe(0);
    expect(FakeBatchWorker.instances).toHaveLength(4); // 3 image hops + 1 merge worker
    const mergeMsg = FakeBatchWorker.instances[3]!.posted[0]!;
    expect(FakeBatchWorker.instances[3]!.senderInputs).toEqual([]);
    for (const w of FakeBatchWorker.instances.slice(0, 3)) {
      expect(w.posted[0]).toMatchObject({ type: 'run', job: { options: { preview: false } } });
    }
    expect(mergeMsg.type).toBe('merge-pdf');
    if (mergeMsg.type === 'merge-pdf') {
      const texts = await Promise.all(mergeMsg.job.inputs.map((b) => b.text()));
      expect(texts).toEqual(['pdf:first.png', 'pdf:second.jpg', 'pdf:third.webp']);
    }
    expect(res).toMatchObject({ name: 'images.pdf', format: 'pdf', ext: 'pdf', imageCount: 3, pages: 3 });
    expect(events.filter((e) => e.type === 'item-start').map((e) => e.name)).toEqual(['first.png', 'second.jpg', 'third.webp']);
    expect(events.some((e) => e.type === 'merge-start')).toBe(true);
    expect(events.at(-1)?.type).toBe('done');
  });

  it('uses the PDF worker to size a single scan after the other scans are removed', async () => {
    FakeBatchWorker.onSpawn = (worker) => {
      queueMicrotask(() => {
        worker.emit({ type: 'done', result: { output: new Blob(['scan']), ext: 'pdf', mime: 'application/pdf' }, at: 1 });
      });
    };
    const handle = runImageBatchToPdf([img('1', 'slip.png')], () => {}, { paper: 'letter' });
    const result = await handle.done;
    expect(FakeBatchWorker.instances).toHaveLength(2);
    expect(FakeBatchWorker.instances[1]!.posted[0]).toMatchObject({ type: 'merge-pdf', job: { paper: 'letter' } });
    expect(FakeBatchWorker.liveCount).toBe(0);
    expect(result.name).toBe('slip.pdf');
    expect(result.pages).toBe(1);
  });

  it('single-image batch skips the MuPDF merge worker', async () => {
    FakeBatchWorker.onSpawn = (w) => {
      queueMicrotask(() => {
        w.emit({ type: 'done', result: { output: new Blob(['one-pdf']), ext: 'pdf', mime: 'application/pdf' }, at: 1 });
      });
    };
    const handle = runImageBatchToPdf([img('1', 'solo.png')], () => {});
    const res = await handle.done;
    expect(FakeBatchWorker.instances).toHaveLength(1);
    expect(res.name).toBe('solo.pdf');
    expect(res.pages).toBe(1);
  });

  it.each(['run', 'merge-pdf'])('terminates the worker if sending %s throws', async (type) => {
    FakeBatchWorker.onSpawn = (w) => {
      const send = w.postMessage.bind(w);
      w.postMessage = (msg) => {
        if (msg.type === type) throw new Error('transfer failed');
        send(msg);
        queueMicrotask(() => w.emit({
          type: 'done', result: { output: new Blob(['p']), ext: 'pdf', mime: 'application/pdf' }, at: 1,
        }));
      };
    };
    const events: BatchPdfEvent[] = [];
    const handle = runImageBatchToPdf([img('1', 'a.png'), img('2', 'b.png')], (e) => events.push(e));
    await expect(handle.done).rejects.toThrow('transfer failed');
    handle.cancel();
    expect(events.at(-1)?.type).toBe('error');
    expect(FakeBatchWorker.liveCount).toBe(0);
    expect(FakeBatchWorker.instances).toHaveLength(type === 'run' ? 1 : 3);
  });

  it('allows cancellation from merge-start before posting the PDFs', async () => {
    FakeBatchWorker.onSpawn = (w) => queueMicrotask(() => w.emit({
      type: 'done', result: { output: new Blob(['p']), ext: 'pdf', mime: 'application/pdf' }, at: 1,
    }));
    const events: BatchPdfEvent[] = [];
    const handle = runImageBatchToPdf([img('1', 'a.png'), img('2', 'b.png')], (e) => {
      events.push(e);
      if (e.type === 'merge-start') handle.cancel();
    });
    await expect(handle.done).rejects.toThrow('Cancelled');
    expect(FakeBatchWorker.instances[2]!.posted).toEqual([]);
    expect(FakeBatchWorker.liveCount).toBe(0);
    expect(events.slice(-2).map((e) => e.type)).toEqual(['merge-start', 'cancelled']);
  });

  it('cancelling mid-batch terminates the active worker and stops remaining images and merge', async () => {
    const events: BatchPdfEvent[] = [];
    let handle!: ReturnType<typeof runImageBatchToPdf>;
    FakeBatchWorker.onSpawn = (w) => {
      queueMicrotask(() => {
        const msg = w.posted[0];
        if (msg?.type === 'run' && msg.job.name === 'first.png') {
          w.emit({ type: 'done', result: { output: new Blob(['p1']), ext: 'pdf', mime: 'application/pdf' }, at: 1 });
        } else if (msg?.type === 'run' && msg.job.name === 'second.png') {
          handle.cancel();
        }
      });
    };
    handle = runImageBatchToPdf(
      [img('1', 'first.png'), img('2', 'second.png'), img('3', 'third.png')],
      (e) => events.push(e),
    );
    await expect(handle.done).rejects.toThrow(/Cancelled/);
    expect(FakeBatchWorker.instances).toHaveLength(2);
    expect(FakeBatchWorker.liveCount).toBe(0);
    expect(events.some((e) => e.type === 'merge-start')).toBe(false);
    expect(events.filter((e) => e.type === 'cancelled')).toHaveLength(1);
  });

  it('cancelling during the merge phase terminates the merge worker cleanly', async () => {
    const events: BatchPdfEvent[] = [];
    let handle!: ReturnType<typeof runImageBatchToPdf>;
    FakeBatchWorker.onSpawn = (w) => {
      queueMicrotask(() => {
        const msg = w.posted[0];
        if (msg?.type === 'run') {
          w.emit({ type: 'done', result: { output: new Blob(['p']), ext: 'pdf', mime: 'application/pdf' }, at: 1 });
        } else if (msg?.type === 'merge-pdf') {
          handle.cancel();
        }
      });
    };
    handle = runImageBatchToPdf([img('1', 'a.png'), img('2', 'b.png')], (e) => events.push(e));
    await expect(handle.done).rejects.toThrow(/Cancelled/);
    expect(FakeBatchWorker.instances).toHaveLength(3);
    expect(FakeBatchWorker.liveCount).toBe(0);
    expect(events.at(-1)?.type).toBe('cancelled');
  });

  it('stops early when cumulative intermediate PDF bytes exceed limit', async () => {
    FakeBatchWorker.onSpawn = (w) => {
      queueMicrotask(() => {
        w.emit({
          type: 'done',
          result: { output: new Blob([new Uint8Array(500)]), ext: 'pdf', mime: 'application/pdf' },
          at: 1,
        });
      });
    };
    const handle = runImageBatchToPdf(
      [img('1', 'a.png'), img('2', 'b.png'), img('3', 'c.png')],
      () => {},
      { limits: { maxIntermediateBytes: 800 } },
    );
    await expect(handle.done).rejects.toThrow(/exceed 800 B/);
    expect(FakeBatchWorker.instances).toHaveLength(2); // stopped on image 2, never ran image 3 or merge
    expect(FakeBatchWorker.liveCount).toBe(0);
  });
});
