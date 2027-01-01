import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { inspect } from './inspect';
import type { InspectResponse } from './inspect.worker';

class FakeInspectWorker {
  static instances: FakeInspectWorker[] = [];
  onmessage: ((e: MessageEvent<InspectResponse>) => void) | null = null;
  onerror: ((e: ErrorEvent) => void) | null = null;
  terminated = false;

  constructor() {
    FakeInspectWorker.instances.push(this);
  }

  postMessage() {}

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
    vi.stubGlobal('Worker', realWorker);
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
