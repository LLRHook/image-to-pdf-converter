import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Route } from './graph';
import { runRoute, type RunEvent } from './runner';
import type { FromWorker, ToWorker } from './types';

class FakeWorker {
  static instances: FakeWorker[] = [];
  onmessage: ((e: MessageEvent<FromWorker>) => void) | null = null;
  onerror: ((e: ErrorEvent) => void) | null = null;
  onmessageerror: ((e: MessageEvent) => void) | null = null;
  posted: ToWorker[] = [];
  terminated = false;

  constructor(
    readonly url: URL | string,
    readonly opts?: WorkerOptions,
  ) {
    FakeWorker.instances.push(this);
  }

  postMessage(msg: ToWorker) {
    this.posted.push(msg);
  }

  terminate() {
    this.terminated = true;
  }

  emit(data: FromWorker) {
    this.onmessage?.({ data } as MessageEvent<FromWorker>);
  }

  emitError(message: string) {
    this.onerror?.({ message } as ErrorEvent);
  }

  emitMessageError() {
    this.onmessageerror?.({} as MessageEvent);
  }
}

const twoHopRoute: Route = {
  from: 'svg',
  to: 'jpg',
  cost: 2,
  fidelity: 'raster',
  notes: [],
  hops: [
    {
      engine: 'resvg',
      from: 'svg',
      to: 'png',
      fidelity: 'raster',
      cost: 1,
      mayBundle: false,
      stages: [{ id: 'decode', label: 'Decode' }, { id: 'encode', label: 'Encode' }],
    },
    {
      engine: 'magick',
      from: 'png',
      to: 'jpg',
      fidelity: 'lossy',
      cost: 1,
      mayBundle: false,
      stages: [{ id: 'decode', label: 'Decode' }, { id: 'encode', label: 'Encode' }],
    },
  ],
};

describe('runRoute cancellation and worker lifecycle', () => {
  const realWorker = globalThis.Worker;

  beforeEach(() => {
    FakeWorker.instances = [];
    vi.stubGlobal('Worker', FakeWorker as unknown as typeof Worker);
  });

  afterEach(() => {
    vi.stubGlobal('Worker', realWorker);
  });

  it('cancelling mid-hop terminates the worker, emits cancelled once, and ignores late messages', async () => {
    const events: RunEvent[] = [];
    const handle = runRoute(twoHopRoute, new Blob(['<svg/>']), 'pic.svg', (e) => events.push(e), { fallback: false });
    const w0 = FakeWorker.instances[0]!;
    expect(w0).toBeDefined();

    handle.cancel();
    handle.cancel(); // idempotent
    expect(w0.terminated).toBe(true);

    // Late messages after cancel must be ignored.
    w0.emit({ type: 'progress', value: 0.5, at: 10 });
    w0.emit({ type: 'done', result: { output: new Blob(['png']), ext: 'png', mime: 'image/png' }, at: 11 });

    await expect(handle.done).rejects.toThrow(/Cancelled/);
    expect(FakeWorker.instances).toHaveLength(1);
    expect(events.filter((e) => e.type === 'cancelled')).toHaveLength(1);
    expect(events.some((e) => e.type === 'progress' || e.type === 'done')).toBe(false);
  });

  it('cancelling between hops prevents spawning the next hop worker', async () => {
    const events: RunEvent[] = [];
    let handle!: ReturnType<typeof runRoute>;
    handle = runRoute(
      twoHopRoute,
      new Blob(['<svg/>']),
      'pic.svg',
      (e) => {
        events.push(e);
        if (e.type === 'hop-done' && e.hop === 0) handle.cancel();
      },
      { fallback: false },
    );

    const w0 = FakeWorker.instances[0]!;
    w0.emit({ type: 'done', result: { output: new Blob(['png-bytes']), ext: 'png', mime: 'image/png' }, at: 5 });

    await expect(handle.done).rejects.toThrow(/Cancelled/);
    expect(FakeWorker.instances).toHaveLength(1);
    expect(w0.terminated).toBe(true);
    expect(events.map((e) => e.type)).toEqual(['hop-start', 'hop-done', 'cancelled']);
  });

  it('cancelling after completion is a no-op and never emits cancelled after done', async () => {
    const oneHop: Route = { ...twoHopRoute, to: 'png', hops: [twoHopRoute.hops[0]!] };
    const events: RunEvent[] = [];
    const handle = runRoute(oneHop, new Blob(['<svg/>']), 'pic.svg', (e) => events.push(e), { fallback: false });

    const w0 = FakeWorker.instances[0]!;
    w0.emit({ type: 'done', result: { output: new Blob(['png-bytes']), ext: 'png', mime: 'image/png' }, at: 5 });

    const res = await handle.done;
    expect(res.name).toBe('pic.png');
    handle.cancel();
    expect(events.map((e) => e.type)).toEqual(['hop-start', 'hop-done', 'done']);
  });

  it('passes hop outputs in order and terminates every hop worker', async () => {
    const events: RunEvent[] = [];
    const handle = runRoute(twoHopRoute, new Blob(['svg-in']), 'pic.svg', (e) => events.push(e), { fallback: false });

    const w0 = FakeWorker.instances[0]!;
    const msg0 = w0.posted[0];
    expect(msg0?.type).toBe('run');
    if (msg0?.type === 'run') expect(msg0.job.engine).toBe('resvg');
    w0.emit({ type: 'done', result: { output: new Blob(['mid-png']), ext: 'png', mime: 'image/png' }, at: 5 });

    // Flush microtasks so hop 1 spawns.
    await new Promise((r) => setTimeout(r, 0));
    const w1 = FakeWorker.instances[1]!;
    const msg1 = w1.posted[0];
    expect(msg1?.type).toBe('run');
    if (msg1?.type === 'run') {
      expect(msg1.job.engine).toBe('magick');
      expect(await msg1.job.input.text()).toBe('mid-png');
    }
    w1.emit({ type: 'done', result: { output: new Blob(['final-jpg']), ext: 'jpg', mime: 'image/jpeg' }, at: 9 });

    const res = await handle.done;
    expect(w0.terminated).toBe(true);
    expect(w1.terminated).toBe(true);
    expect(res.name).toBe('pic.jpg');
    expect(await res.blob.text()).toBe('final-jpg');
    expect(events.filter((e) => e.type === 'hop-start').map((e) => e.engine)).toEqual(['resvg', 'magick']);
  });

  it('rejects cleanly on worker messageerror instead of hanging', async () => {
    const oneHop: Route = { ...twoHopRoute, to: 'png', hops: [twoHopRoute.hops[0]!] };
    const events: RunEvent[] = [];
    const handle = runRoute(oneHop, new Blob(['<svg/>']), 'pic.svg', (e) => events.push(e), { fallback: false });

    const w0 = FakeWorker.instances[0]!;
    w0.emitMessageError();

    await expect(handle.done).rejects.toThrow(/could not be transferred/);
    expect(w0.terminated).toBe(true);
    expect(events.at(-1)?.type).toBe('error');
  });

  it('re-entrant cancel() inside hop-start of hop 2 rejects done immediately without hanging', async () => {
    const events: RunEvent[] = [];
    let handle!: ReturnType<typeof runRoute>;
    handle = runRoute(
      twoHopRoute,
      new Blob(['<svg/>']),
      'pic.svg',
      (e) => {
        events.push(e);
        if (e.type === 'hop-start' && e.hop === 1) handle.cancel();
      },
      { fallback: false },
    );

    const w0 = FakeWorker.instances[0]!;
    w0.emit({ type: 'done', result: { output: new Blob(['png-bytes']), ext: 'png', mime: 'image/png' }, at: 5 });

    await expect(handle.done).rejects.toThrow(/Cancelled/);
    expect(FakeWorker.instances).toHaveLength(2);
    const w1 = FakeWorker.instances[1]!;
    expect(w1.terminated).toBe(true);
    expect(w1.posted).toHaveLength(0);
    expect(events.map((e) => e.type)).toEqual(['hop-start', 'hop-done', 'hop-start', 'cancelled']);
  });
});
