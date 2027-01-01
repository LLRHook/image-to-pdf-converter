import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BatchInspector, inspect } from './inspect';
import type { InspectRequest, InspectResponse } from './inspect.worker';

class FakeInspectWorker {
  static instances: FakeInspectWorker[] = [];
  onmessage: ((e: MessageEvent<InspectResponse>) => void) | null = null;
  onerror: ((e: ErrorEvent) => void) | null = null;
  terminated = false;

  constructor() {
    FakeInspectWorker.instances.push(this);
  }

  posted: InspectRequest[] = [];
  postMessage(request: InspectRequest) {
    this.posted.push(request);
  }

  terminate() {
    this.terminated = true;
  }

  emit(data: InspectResponse) {
    this.onmessage?.({ data } as MessageEvent<InspectResponse>);
  }
}

describe('inspect worker lifecycle and cancellation', () => {
  const realWorker = globalThis.Worker;

  beforeEach(() => {
    FakeInspectWorker.instances = [];
    vi.stubGlobal('Worker', FakeInspectWorker as unknown as typeof Worker);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.stubGlobal('Worker', realWorker);
  });

  const item = (id: string) => ({ id, file: new File([id], 'scan.jpg'), inspecting: true });

  it('reuses one format-only worker and follows the edited list without reading removed files', () => {
    const report = vi.fn();
    const inspector = new BatchInspector(report);
    const a = item('a'), b = item('b'), c = item('c'), d = item('d');
    inspector.sync([a, b, c]);
    inspector.sync([c, a, d]); // reorder, remove b, append d with identical filenames
    const worker = FakeInspectWorker.instances[0]!;
    expect(worker.posted).toEqual([{ blob: a.file, name: 'scan.jpg', formatOnly: true }]);
    worker.emit({ ok: true, format: 'png', structure: null });
    inspector.sync([c, { ...a, inspecting: false }, d]);
    worker.emit({ ok: true, format: 'webp', structure: null });
    inspector.sync([d]);
    worker.emit({ ok: true, format: 'jpg', structure: null });
    inspector.sync([]);
    expect(worker.posted.map((msg) => msg.blob)).toEqual([a.file, c.file, d.file]);
    expect(report.mock.calls).toEqual([['a', 'png'], ['c', 'webp'], ['d', 'jpg']]);
    expect(FakeInspectWorker.instances).toHaveLength(1);
    expect(worker.terminated).toBe(true);
  });

  it('terminates removed or stalled reads, ignoring late responses even after resuming the same id', () => {
    vi.useFakeTimers();
    const report = vi.fn();
    const inspector = new BatchInspector(report);
    const a = item('a'), b = item('b');
    inspector.sync([a, b]);
    inspector.sync([b]);
    inspector.sync([]); // paused over the byte or file limit
    inspector.sync([b]);
    const workers = FakeInspectWorker.instances;
    expect(workers.map((w) => w.terminated)).toEqual([true, true, false]);
    workers[0]!.emit({ ok: true, format: 'txt', structure: null });
    workers[1]!.onerror?.({} as ErrorEvent);
    expect(report).not.toHaveBeenCalled();
    vi.advanceTimersByTime(15_000);
    expect(workers[2]!.terminated).toBe(true);
    expect(report.mock.calls).toEqual([['b']]);
    inspector.sync([item('c')]);
    inspector.stop();
    vi.runAllTimers();
    expect(workers[3]!.terminated).toBe(true);
    expect(report).toHaveBeenCalledTimes(1);
  });

  it('releases inspectors on synchronous transfer failure', async () => {
    vi.spyOn(FakeInspectWorker.prototype, 'postMessage').mockImplementation(() => { throw new Error('clone failed'); });
    const report = vi.fn();
    new BatchInspector(report).sync([item('a')]);
    await expect(inspect(new Blob(['test']), 'a.txt')).rejects.toThrow('clone failed');
    expect(report.mock.calls).toEqual([['a']]);
    expect(FakeInspectWorker.instances.map((w) => w.terminated)).toEqual([true, true]);
  });

  it('rejects immediately without spawning a worker when signal is already aborted', async () => {
    const ac = new AbortController();
    ac.abort();
    await expect(inspect(new Blob(['abc']), 'a.txt', 'txt', ac.signal)).rejects.toMatchObject({ name: 'AbortError' });
    expect(FakeInspectWorker.instances).toHaveLength(0);
  });

  it('terminates the worker immediately when aborted mid-flight', async () => {
    const ac = new AbortController();
    const p = inspect(new Blob(['abc']), 'a.txt', 'txt', ac.signal);
    const w = FakeInspectWorker.instances[0]!;
    expect(w).toBeDefined();
    expect(w.terminated).toBe(false);

    ac.abort();
    expect(w.terminated).toBe(true);
    await expect(p).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('terminates the worker on normal completion', async () => {
    const ac = new AbortController();
    const p = inspect(new Blob(['abc']), 'a.txt', 'txt', ac.signal);
    const w = FakeInspectWorker.instances[0]!;
    w.emit({ ok: true, format: 'txt', structure: null });
    const r = await p;
    expect(r).toEqual({ ok: true, format: 'txt', structure: null });
    expect(w.terminated).toBe(true);
  });
});
