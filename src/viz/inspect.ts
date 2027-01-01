import type { FormatId } from '../core/formats';
import type { InspectRequest, InspectResponse } from './inspect.worker';

function spawnInspector() {
  return new Worker(new URL('./inspect.worker.ts', import.meta.url), { type: 'module', name: 'inspect' });
}

const INSPECT_TIMEOUT = 15_000;

/** The visible list is the only queue. Keep just one request in flight, even during edits. */
export class BatchInspector {
  private worker: Worker | null = null;
  private active: { id: string } | null = null;
  private timer?: ReturnType<typeof setTimeout>;

  constructor(private readonly report: (id: string, format?: FormatId) => void) {}

  stop() {
    clearTimeout(this.timer);
    this.worker?.terminate();
    this.worker = null;
    this.active = null;
  }

  sync(items: readonly { id: string; file: File; inspecting: boolean }[]) {
    if (this.active !== null) {
      if (items.some((it) => it.id === this.active?.id && it.inspecting)) return;
      this.stop(); // Removed mid-read. Discard that worker and any late response.
    }
    const next = items.find((it) => it.inspecting);
    if (!next) return this.stop();
    const { id, file } = next;
    const request = { id };
    this.active = request;
    const failed = () => {
      if (this.active !== request) return;
      this.stop();
      this.report(id); // Preserve the extension fallback on an unreadable header.
    };
    try {
      const worker = (this.worker ??= spawnInspector());
      worker.onerror = worker.onmessageerror = failed;
      worker.onmessage = ({ data }: MessageEvent<InspectResponse>) => {
        if (this.active !== request) return;
        clearTimeout(this.timer);
        this.active = null;
        this.report(id, data.ok ? data.format : undefined);
      };
      this.timer = setTimeout(failed, INSPECT_TIMEOUT);
      worker.postMessage({ blob: file, name: file.name, formatOnly: true } satisfies InspectRequest);
    } catch {
      queueMicrotask(failed);
    }
  }
}

/** One short-lived worker per inspection; terminated on completion, timeout, or AbortSignal. */
export function inspect(
  blob: Blob,
  name: string,
  format?: FormatId,
  signal?: AbortSignal,
): Promise<Extract<InspectResponse, { ok: true }>> {
  if (signal?.aborted) {
    return Promise.reject(new DOMException('Inspection aborted', 'AbortError'));
  }
  return new Promise((resolve, reject) => {
    const w = spawnInspector();
    let finished = false;
    const cleanup = () => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      w.terminate();
    };
    const onAbort = () => {
      cleanup();
      reject(new DOMException('Inspection aborted', 'AbortError'));
    };
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error('Inspecting the file took too long'));
    }, INSPECT_TIMEOUT);
    signal?.addEventListener('abort', onAbort, { once: true });
    w.onmessage = (e: MessageEvent<InspectResponse>) => {
      if (finished) return;
      cleanup();
      if (e.data.ok) resolve(e.data);
      else reject(new Error(e.data.error));
    };
    w.onerror = (e) => {
      if (finished) return;
      cleanup();
      reject(new Error(e.message || 'Inspector crashed'));
    };
    w.onmessageerror = () => {
      cleanup();
      reject(new Error('Inspector response could not be transferred'));
    };
    try {
      w.postMessage({ blob, name, format } satisfies InspectRequest);
    } catch (err) {
      cleanup();
      reject(err);
    }
  });
}
