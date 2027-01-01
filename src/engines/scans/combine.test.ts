import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { zlibSync } from 'fflate';
import * as mupdf from 'mupdf';
import { blobOf, runEngine, testContext } from '../../core/testing';
import { EngineUnsupportedError } from '../../core/types';
import engine from '../magick/engine';
import { initMagick } from '../magick/runtime';
import { encodePng, pngFile, solidRaster, withExifOrientation } from '../magick/test-utils';
import { combineScans } from './combine';
import { readScan } from './read';

const pixels = (gray = false) => {
  const header = new Uint8Array(13);
  header.set([32, 0, 0, 0, 24, 8, gray ? 0 : 2], 3);
  const stride = 1 + 32 * (gray ? 1 : 3);
  const raw = new Uint8Array(stride * 24);
  for (let i = 0; i < 24; i++) {
    for (let j = 1; j < stride; j++) raw[stride * i + j] = gray ? 127 : [7, 21, 213][(j - 1) % 3]!;
  }
  return { header, data: zlibSync(raw) };
};
const rgb = pixels();
const gray = pixels(true);
const png = (p = rgb, extra: [string, Uint8Array][] = []) => pngFile([
  ['IHDR', p.header], ...extra, ['IDAT', p.data.slice(0, 10)], ['IDAT', p.data.slice(10)],
]);
const rgba = encodePng(solidRaster(24, 32, [230, 30, 11, 255]));
let jpeg: Uint8Array;

beforeAll(async () => {
  await initMagick(testContext());
  jpeg = (await runEngine(engine, { input: rgba, name: 'test.png', from: 'png', to: 'jpg' })).bytes;
});

afterEach(() => vi.unstubAllGlobals());

function decoder() {
  const close = vi.fn();
  const open = vi.fn(async (file: Blob) => {
    const isJpeg = new Uint8Array(await file.slice(0, 1).arrayBuffer())[0] === 255;
    return { width: isJpeg ? 24 : 32, height: isJpeg ? 32 : 24, close };
  });
  vi.stubGlobal('createImageBitmap', open);
  return { open, close };
}

describe('direct scan placement', () => {
  it.each(['a4', 'letter'] as const)('preserves JPEG and RGB/gray PNG on %s without copying text metadata', async paper => {
    const { close } = decoder();
    const tagged = png(rgb, [['tEXt', new TextEncoder().encode('Name\0local notes')]]);
    const inputs = [blobOf(jpeg), blobOf(tagged), blobOf(png(gray))];
    const ctx = testContext();
    const progress = vi.spyOn(ctx, 'progress');
    const result = await combineScans({ inputs, paper }, ctx);
    expect(result.type).toBe('application/pdf');
    expect(close).toHaveBeenCalledTimes(3);
    expect(progress.mock.calls).toEqual([[1 / 3], [2 / 3], [1]]);
    const bytes = Buffer.from(await result.arrayBuffer());
    expect(bytes.includes('local notes')).toBe(false);
    for (const payload of [jpeg, rgb.data, gray.data]) expect(bytes.includes(payload)).toBe(true);
    const ascii = bytes.toString('latin1');
    const xref = Number(ascii.split('startxref\n').at(-1)?.split('\n')[0]);
    const table = ascii.slice(xref).split('\n');
    expect(table.slice(0, 3)).toEqual(['xref', '0 12', '0000000000 65535 f ']);
    for (let id = 1; id < 12; id++) {
      const offset = Number(table[id + 2]!.slice(0, 10));
      expect(ascii.startsWith(`${id} 0 obj\n`, offset)).toBe(true);
    }
    const doc = mupdf.Document.openDocument(bytes, 'application/pdf');
    try {
      expect(doc.countPages()).toBe(3);
      const dims = paper === 'a4' ? [595, 842] : [612, 792];
      const centers = [[230, 30, 11], [7, 21, 213], [127, 127, 127]];
      for (const [i, expected] of centers.entries()) {
        const page = doc.loadPage(i);
        const pix = page.toPixmap(mupdf.Matrix.identity, mupdf.ColorSpace.DeviceRGB, false);
        try {
          expect(page.getBounds().slice(2).map(Math.round)).toEqual(i ? [...dims].reverse() : dims);
          const rgbAt = (x: number, y: number) => {
            const p = (Math.floor(y) * pix.getWidth() + Math.floor(x)) * 3;
            return [...pix.getPixels().slice(p, p + 3)];
          };
          expect(rgbAt(12, 12)).toEqual([255, 255, 255]);
          const center = rgbAt(pix.getWidth() / 2, pix.getHeight() / 2);
          for (const [k, value] of expected.entries()) expect(Math.abs(center[k]! - value)).toBeLessThanOrEqual(i ? 0 : 3);
        } finally {
          pix.destroy();
          page.destroy();
        }
      }
    } finally {
      doc.destroy();
    }
  });

  it('rejects EXIF, profiles, comments, trailing bytes, additional scans and damaged JPEG', async () => {
    const { open } = decoder();
    const metadata = (tag: number) => new Blob([jpeg.slice(0, 20), new Uint8Array([255, tag, 0, 4, 65, 0]), jpeg.slice(20)]);
    for (const img of [
      blobOf(withExifOrientation(jpeg, 6)), metadata(0xe2), metadata(0xfe),
      new Blob([jpeg.slice(), 'tail']), new Blob([jpeg.slice(), jpeg.slice()]),
      blobOf(jpeg.slice(0, -1)), new Blob([jpeg.slice(0, -2), new Uint8Array([255, 218, 255, 217])]),
    ]) expect(await readScan(img)).toBeNull();
    expect(open).not.toHaveBeenCalled();
  });

  it('falls back on alpha, transparency keys, extra frames, interlacing and unsupported color data', async () => {
    const { open } = decoder();
    for (const key of ['tRNS', 'acTL', 'iCCP', 'PLTE', 'eXIf', 'gAMA']) {
      expect(await readScan(blobOf(png(rgb, [[key, new Uint8Array(6)]])))).toBeNull();
    }
    for (const [offset, value] of [[8, 16], [9, 3], [9, 4], [12, 1], [0, 1], [3, 0]] as const) {
      const header = rgb.header.slice();
      header[offset] = value;
      expect(await readScan(blobOf(png({ header, data: rgb.data })))).toBeNull();
    }
    expect(await readScan(blobOf(rgba))).toBeNull();
    expect(open).not.toHaveBeenCalled();
  });

  it('accepts no proper prefix of either image and checks PNG chunk boundaries and CRCs', async () => {
    const { open } = decoder();
    for (const bytes of [jpeg, png()]) {
      for (let i = 0; i < bytes.length; i++) expect(await readScan(blobOf(bytes.slice(0, i)))).toBeNull();
    }
    const damaged = png();
    damaged[44] = damaged[44]! ^ 8;
    expect(await readScan(blobOf(damaged))).toBeNull();
    expect(await readScan(blobOf(pngFile([
      ['IHDR', rgb.header], ['IDAT', rgb.data.slice(0, 2)], ['tEXt', new Uint8Array()], ['IDAT', rgb.data.slice(2)],
    ])))).toBeNull();
    expect(open).not.toHaveBeenCalled();
  });

  it('requires a successful native decode with matching dimensions, closing every bitmap', async () => {
    const file = blobOf(png());
    vi.stubGlobal('createImageBitmap', undefined);
    expect(await readScan(file)).toBeNull();
    const { open, close } = decoder();
    open.mockRejectedValueOnce(new Error('decode')).mockResolvedValueOnce({ width: 32, height: 23, close });
    expect(await readScan(file)).toBeNull();
    expect(await readScan(file)).toBeNull();
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('declines the entire set when one page or limit needs the standard route', async () => {
    decoder();
    const inputs = [blobOf(png()), blobOf(jpeg)];
    for (const limits of [{ maxPages: 1 }, { maxOutputBytes: 100 }, { inputs: [...inputs, blobOf(rgba)] }]) {
      await expect(combineScans({ inputs, paper: 'a4', ...limits }, testContext())).rejects.toBeInstanceOf(EngineUnsupportedError);
    }
  });
});
