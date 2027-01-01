import type { FormatId } from '../core/formats';
import type { InspectRequest, InspectResponse } from './inspect.worker';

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
    const w = new Worker(new URL('./inspect.worker.ts', import.meta.url), { type: 'module', name: 'inspect' });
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
    }, 15_000);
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
    w.postMessage({ blob, name, format } satisfies InspectRequest);
  });
}
