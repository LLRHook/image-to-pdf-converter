import type * as MuPdf from 'mupdf';
// A relative path (not the bare "mupdf/dist/..." specifier) because the package's
// `exports` map does not expose the wasm file. Vite emits it as a hashed asset.
import wasmUrl from '../../../node_modules/mupdf/dist/mupdf-wasm.wasm?url';
import type { EngineContext } from '../../core/types';

export type Mupdf = typeof MuPdf;

/** Evict MuPDF's decoded resource cache periodically during multi-page batches to cap wasm heap growth. */
export const STORE_FLUSH_INTERVAL = 16;

let mupdfReady: Promise<Mupdf> | null = null;
let current: Pick<EngineContext, 'log'> | null = null;

/**
 * mupdf's glue reads `globalThis.$libmupdf_wasm_Module` before it starts, so
 * the wasm bytes we downloaded through ctx.fetchAsset go straight in as
 * `wasmBinary`: the library never fetches anything itself.
 */
export function loadMupdf(ctx: Pick<EngineContext, 'fetchAsset' | 'log'>): Promise<Mupdf> {
  current = ctx;
  mupdfReady ??= (async () => {
    const wasmBinary = await ctx.fetchAsset(wasmUrl);
    (globalThis as Record<string, unknown>).$libmupdf_wasm_Module = {
      wasmBinary,
      print: () => {},
      printErr: (m: unknown) => current?.log(String(m)),
    };
    return (await import('mupdf')) as Mupdf;
  })().catch((e) => {
    mupdfReady = null;
    throw e;
  });
  return mupdfReady;
}

export function flushStore(mupdf: Mupdf): void {
  if (typeof mupdf.shrinkStore === 'function') mupdf.shrinkStore(0);
}
