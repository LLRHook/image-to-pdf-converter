import { test, expect, type Page } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as mupdf from 'mupdf';
import { zlibSync } from 'fflate';
import { encodePng, pngFile, solidRaster } from '../../src/engines/magick/test-utils';
import { CSV, makePng } from './fixtures';

/** Every request the page (and its workers) makes, so privacy can be asserted. */
function watchNetwork(page: Page) {
  const seen: { url: string; method: string; hasBody: boolean }[] = [];
  page.on('request', (r) => seen.push({ url: r.url(), method: r.method(), hasBody: !!r.postDataBuffer() }));
  return seen;
}

/** Records requestAnimationFrame deltas so we can check the animation stays smooth. */
async function startFrameProbe(page: Page) {
  await page.evaluate(() => {
    const w = window as unknown as { __frames: number[]; __probe: boolean };
    w.__frames = [];
    w.__probe = true;
    let last = performance.now();
    const tick = (t: number) => {
      w.__frames.push(t - last);
      last = t;
      if (w.__probe) requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  });
}
async function stopFrameProbe(page: Page): Promise<number[]> {
  return page.evaluate(() => {
    const w = window as unknown as { __frames: number[]; __probe: boolean };
    w.__probe = false;
    return w.__frames.slice(1);
  });
}
const pct = (xs: number[], p: number) => [...xs].sort((a, b) => a - b)[Math.min(xs.length - 1, Math.floor(xs.length * p))] ?? 0;

async function convertInApp(page: Page, file: { name: string; mimeType: string; buffer: Buffer }, target: string) {
  await page.goto('/');
  await page.locator('input[type=file]').setInputFiles(file);
  await expect(page.locator('.picker')).toBeVisible();
  await page.getByRole('button', { name: new RegExp(`^${target}`) }).first().click();
  await startFrameProbe(page);
  await page.getByRole('button', { name: new RegExp(`^Convert to ${target}`) }).click();
  const dl = page.getByRole('button', { name: /^Download/ });
  await expect(dl).toBeVisible({ timeout: 120_000 });
  const frames = await stopFrameProbe(page);
  // Firefox saves displayable types (images) and then opens the saved file in
  // a new tab instead of raising a download event. Accept either.
  const saved = Promise.race([
    page.waitForEvent('download').then(async (d) => ({ name: d.suggestedFilename(), path: (await d.path())! })),
    page.context().waitForEvent('page').then((p) => {
      const path = fileURLToPath(p.url());
      return { name: basename(path), path };
    }),
  ]);
  await dl.click({ noWaitAfter: true });
  return { download: await saved, frames };
}

test('PNG → WebP in the real app: output is valid, no off-origin traffic, smooth animation', async ({ page, baseURL, browserName }) => {
  const net = watchNetwork(page);
  const png = makePng(640, 400, 6);
  const { download, frames } = await convertInApp(page, { name: 'gradient.png', mimeType: 'image/png', buffer: png }, 'WebP');
  expect(download.name).toBe('gradient.webp');
  const bytes = readFileSync(download.path);
  expect(bytes.subarray(0, 4).toString('latin1')).toBe('RIFF');
  expect(bytes.subarray(8, 12).toString('latin1')).toBe('WEBP');

  const origin = new URL(baseURL!).origin;
  const offOrigin = net.filter((r) => !r.url.startsWith(origin) && !r.url.startsWith('blob:') && !r.url.startsWith('data:'));
  expect(offOrigin).toEqual([]);
  expect(net.filter((r) => r.method !== 'GET' || r.hasBody)).toEqual([]);

  // Animation runs on the main thread while engines work in workers.
  // Report the frame budget; fail only on real jank (headless browsers vary).
  const p95 = pct(frames, 0.95);
  test.info().annotations.push({ type: 'frames', description: `n=${frames.length} p50=${pct(frames, 0.5).toFixed(1)}ms p95=${p95.toFixed(1)}ms max=${Math.max(...frames).toFixed(1)}ms` });
  // Frame timing is only meaningful on a quiet, GPU-backed machine. Parallel
  // browsers on the dev server, headless Firefox (software compositing) and
  // headless Chromium without a GPU (SwiftShader: p95 50-83 ms on Linux and
  // Windows) all add noise. Run with FRAME_CHECK=1 and --workers=1 to enforce
  // the budget; on Linux add --use-gl=angle --use-angle=gl-egl. With GPU
  // rendering: p95 ~17 ms in all three browsers on macOS, Chromium on Linux.
  if (process.env.FRAME_CHECK && browserName !== 'firefox') expect(p95).toBeLessThan(50);
});

test('CSV → XLSX in the real app', async ({ page }) => {
  const net = watchNetwork(page);
  const { download } = await convertInApp(page, { name: 'items.csv', mimeType: 'text/csv', buffer: Buffer.from(CSV) }, 'Excel');
  expect(download.name).toBe('items.xlsx');
  const bytes = readFileSync(download.path);
  expect(bytes.subarray(0, 2).toString('latin1')).toBe('PK');
  expect(net.filter((r) => r.method !== 'GET')).toEqual([]);
});

test('input structure is drawn before converting (real PNG chunks)', async ({ page }) => {
  await page.goto('/');
  await page.locator('input[type=file]').setInputFiles({ name: 'g.png', mimeType: 'image/png', buffer: makePng(64, 64, 3) });
  await expect(page.locator('.picker')).toBeVisible();
  // The canvas label is the live description; the picker proves sniffing worked.
  await expect(page.locator('.picker-head')).toContainText('PNG');
});

test('cancellation and rapid file switch leave UI clean with zero off-origin requests', async ({ page, baseURL }) => {
  const net = watchNetwork(page);
  await page.goto('/');

  // Hold the engine script while the real Cancel control is actionable.
  // A fast browser may otherwise finish encoding before the click lands.
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  await page.route('**/core/worker.ts*', async (route) => {
    await gate;
    await route.continue().catch(() => {}); // Cancel can terminate the request.
  }, { times: 1 });
  await page.locator('input[type=file]').setInputFiles({ name: 'first.png', mimeType: 'image/png', buffer: makePng(1024, 768, 6) });
  await expect(page.locator('.picker')).toBeVisible();
  await page.getByRole('button', { name: /^AVIF/ }).first().click();
  await page.getByRole('button', { name: /^Convert to AVIF/ }).click();
  const cancelBtn = page.getByRole('button', { name: /^Cancel$/ });
  try {
    await expect(cancelBtn).toBeVisible({ timeout: 30_000 });
    await cancelBtn.click({ timeout: 10_000 });
  } finally {
    release();
  }
  await expect(page.getByRole('button', { name: /^Start over$/ })).toBeVisible();
  await page.getByRole('button', { name: /^Start over$/ }).click();

  // Immediately load a new file and convert it to verify stale output/inspect never overwrites the new run.
  await page.locator('input[type=file]').setInputFiles({ name: 'second.csv', mimeType: 'text/csv', buffer: Buffer.from(CSV) });
  await expect(page.locator('.picker-head')).toContainText('CSV');
  await page.getByRole('button', { name: /^JSON/ }).first().click();
  await page.getByRole('button', { name: /^Convert to JSON/ }).click();
  const dl = page.getByRole('button', { name: /^Download second\.json/ });
  await expect(dl).toBeVisible({ timeout: 60_000 });

  const origin = new URL(baseURL!).origin;
  expect(net.filter((r) => !r.url.startsWith(origin) && !r.url.startsWith('blob:') && !r.url.startsWith('data:'))).toEqual([]);
  expect(net.filter((r) => r.method !== 'GET' || r.hasBody)).toEqual([]);
});

test('input inspection survives an immediate conversion and corrects a misnamed file format', async ({ page, baseURL }) => {
  const net = watchNetwork(page);
  let delayed = false;
  await page.route('**/inspect.worker*', async (route) => {
    if (!delayed) {
      delayed = true;
      await new Promise((r) => setTimeout(r, 1200));
    }
    await route.continue();
  });

  await page.goto('/');
  // Real PNG bytes with a misleading .jpg extension.
  await page.locator('input[type=file]').setInputFiles({ name: 'misnamed.jpg', mimeType: 'image/jpeg', buffer: makePng(64, 64, 3) });
  await expect(page.locator('.picker-head')).toContainText('JPEG');

  // Start converting immediately while input inspection is still in-flight.
  await page.getByRole('button', { name: /^WebP/ }).first().click();
  await page.getByRole('button', { name: /^Convert to WebP/ }).click();
  await expect(page.getByRole('button', { name: /^Convert again$/ })).toBeVisible({ timeout: 60_000 });

  // Returning to the picker must show the real sniffed PNG format, not the stale JPEG guess.
  await page.getByRole('button', { name: /^Convert again$/ }).click();
  await expect(page.locator('.picker-head')).toContainText('PNG', { timeout: 15_000 });

  const origin = new URL(baseURL!).origin;
  expect(net.filter((r) => !r.url.startsWith(origin) && !r.url.startsWith('blob:') && !r.url.startsWith('data:'))).toEqual([]);
  expect(net.filter((r) => r.method !== 'GET' || r.hasBody)).toEqual([]);
});

test('multi-image to one PDF: reorder, remove, add, combine, verify real PDF page order & visual fidelity, zero off-origin traffic', async ({
  page,
  baseURL,
}) => {
  const net = watchNetwork(page);
  const solidPng = (w: number, h: number, rgba: [number, number, number, number]) =>
    Buffer.from(encodePng(solidRaster(w, h, rgba)));

  const red = solidPng(80, 50, [220, 30, 30, 255]);
  const green = solidPng(60, 90, [30, 200, 40, 255]);
  const blue = solidPng(100, 60, [30, 50, 220, 255]);
  const yellow = solidPng(70, 70, [230, 210, 20, 255]);

  await page.goto('/');
  await page.locator('input[type=file]').setInputFiles([
    { name: 'red.png', mimeType: 'image/png', buffer: red },
    { name: 'green.png', mimeType: 'image/png', buffer: green },
    { name: 'blue.png', mimeType: 'image/png', buffer: blue },
  ]);

  await expect(page.locator('.batch')).toBeVisible();
  await expect(page.locator('.batch-formats')).toContainText('PNG');
  await expect(page.locator('.batch-formats')).toContainText('SVG');
  const names = () => page.locator('.batch-name').allTextContents();
  await expect(page.locator('.batch-name')).toHaveText(['red.png', 'green.png', 'blue.png']);

  // Wait until initial sniffing finishes so buttons & format tags are settled.
  await expect(page.getByRole('button', { name: /^Combine 3 images into PDF$/ })).toBeEnabled({ timeout: 30_000 });

  // Move blue.png to page 1 using accessible keyboard-focusable controls.
  await page.getByRole('button', { name: 'Move blue.png up' }).click();
  await page.getByRole('button', { name: 'Move blue.png up' }).click();
  expect(await names()).toEqual(['blue.png', 'red.png', 'green.png']);

  // Remove green.png and add yellow.png via "Add images".
  await page.getByRole('button', { name: 'Remove green.png' }).click();
  expect(await names()).toEqual(['blue.png', 'red.png']);

  const chooser = page.waitForEvent('filechooser');
  await page.getByRole('button', { name: 'Add images' }).click();
  await (await chooser).setFiles([{ name: 'yellow.png', mimeType: 'image/png', buffer: yellow }]);
  await expect(page.locator('.batch-name')).toHaveText(['blue.png', 'red.png', 'yellow.png']);
  await expect(page.getByRole('button', { name: /^Combine 3 images into PDF$/ })).toBeEnabled({ timeout: 30_000 });

  // Combine into one PDF and download.
  await page.getByRole('button', { name: /^Combine 3 images into PDF$/ }).click();
  const dl = page.getByRole('button', { name: /^Download images\.pdf/ });
  await expect(dl).toBeVisible({ timeout: 120_000 });

  const saved = page.waitForEvent('download');
  await dl.click({ noWaitAfter: true });
  const download = await saved;
  expect(download.suggestedFilename()).toBe('images.pdf');

  // Inspect the real PDF with MuPDF: verify page count, dimensions, order, and rendered pixel colors.
  const pdfBytes = new Uint8Array(readFileSync((await download.path())!));
  expect(Buffer.from(pdfBytes.subarray(0, 5)).toString('latin1')).toBe('%PDF-');
  const doc = mupdf.Document.openDocument(pdfBytes, 'application/pdf');
  try {
    expect(doc.countPages()).toBe(3);
    const expected: Array<{ w: number; h: number; rgb: [number, number, number] }> = [
      { w: 100, h: 60, rgb: [30, 50, 220] }, // page 1: blue
      { w: 80, h: 50, rgb: [220, 30, 30] }, // page 2: red
      { w: 70, h: 70, rgb: [230, 210, 20] }, // page 3: yellow
    ];
    for (let i = 0; i < expected.length; i++) {
      const pg = doc.loadPage(i);
      const [x0, y0, x1, y1] = pg.getBounds();
      expect([Math.round(x1 - x0), Math.round(y1 - y0)]).toEqual([expected[i]!.w, expected[i]!.h]);
      const pix = pg.toPixmap(mupdf.Matrix.identity, mupdf.ColorSpace.DeviceRGB, false);
      const px = pix.getPixels();
      const o = (Math.floor(pix.getHeight() / 2) * pix.getWidth() + Math.floor(pix.getWidth() / 2)) * 3;
      expect([px[o], px[o + 1], px[o + 2]]).toEqual(expected[i]!.rgb);
      pix.destroy();
      pg.destroy();
    }
  } finally {
    doc.destroy();
  }

  // Privacy & zero persistence checks.
  const origin = new URL(baseURL!).origin;
  expect(net.filter((r) => !r.url.startsWith(origin) && !r.url.startsWith('blob:') && !r.url.startsWith('data:'))).toEqual([]);
  expect(net.filter((r) => r.method !== 'GET' || r.hasBody)).toEqual([]);
  const stores = await page.evaluate(async () => ({
    local: localStorage.length,
    session: sessionStorage.length,
    idb: 'databases' in indexedDB ? (await indexedDB.databases()).length : 0,
  }));
  expect(stores).toEqual({ local: 0, session: 0, idb: 0 });

  // Direct edits must invalidate the download even without clicking "Edit order".
  await page.evaluate(() => {
    const revoke = URL.revokeObjectURL.bind(URL);
    URL.revokeObjectURL = (url) => {
      if (url.startsWith('blob:')) document.body.dataset.revoked = 'true';
      revoke(url);
    };
  });
  await page.getByRole('button', { name: 'Move red.png up' }).click();
  await expect(dl).toHaveCount(0);
  await expect(page.locator('body')).toHaveAttribute('data-revoked', 'true');
  await expect(page.locator('.batch-st')).toHaveCount(0);
  await expect(page.locator('.batch-name')).toHaveText(['red.png', 'blue.png', 'yellow.png']);
  await page.getByRole('button', { name: /^Combine 3 images/ }).click();
  await expect(dl).toBeVisible();
  await page.getByRole('button', { name: 'Remove blue.png' }).click();
  await expect(dl).toHaveCount(0);
  await expect(page.getByRole('button', { name: /^Combine 2 images/ })).toBeEnabled();

  // Clear / Start over returns cleanly to hero.
  await page.getByRole('button', { name: /^Start over$/ }).first().click();
  await expect(page.locator('.hero')).toBeVisible();
});

test('mobile print sizes survive editing and change the actual single-sheet download', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/');
  const buffer = Buffer.from(encodePng(solidRaster(40, 80, [30, 200, 40, 255])));
  await page.locator('input[type=file]').setInputFiles([
    { name: 'a.png', mimeType: 'image/png', buffer },
    { name: 'b.png', mimeType: 'image/png', buffer },
  ]);
  const paper = (name: string) => page.getByRole('radio', { name, exact: true });
  await expect(paper('Image size')).toBeChecked();
  for (const width of [320, 390]) {
    await page.setViewportSize({ width, height: 844 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    const size = await page.getByRole('button', { name: 'Remove b.png' }).boundingBox();
    expect(size?.height).toBeGreaterThanOrEqual(44);
    expect(size?.width).toBeGreaterThanOrEqual(40);
  }
  await paper('US Letter').check();
  await page.getByRole('button', { name: 'Remove b.png' }).click();

  const checkDownload = async (width: number, height: number) => {
    await page.getByRole('button', { name: /^Combine 1 image into PDF/ }).click();
    const button = page.getByRole('button', { name: /^Download a\.pdf/ });
    await expect(button).toBeVisible({ timeout: 60_000 });
    const saved = page.waitForEvent('download');
    await button.click({ noWaitAfter: true });
    const download = await saved;
    const bytes = new Uint8Array(readFileSync((await download.path())!));
    const pdf = mupdf.Document.openDocument(bytes, 'application/pdf');
    try {
      expect(pdf.countPages()).toBe(1);
      const sheet = pdf.loadPage(0);
      try {
        expect(sheet.getBounds().map(Math.round)).toEqual([0, 0, width, height]);
      } finally {
        sheet.destroy();
      }
    } finally {
      pdf.destroy();
    }
  };

  await expect(paper('US Letter')).toBeChecked();
  await checkDownload(612, 792);
  await page.getByRole('button', { name: 'Edit order' }).click();
  await expect(paper('US Letter')).toBeChecked();
  await paper('A4').check();
  await expect(page.locator('#paper-hint')).toContainText('210 × 297 mm');
  await checkDownload(595, 842);
});

test('multi-image batch flags unsupported files clearly and lets the user remove them', async ({ page }) => {
  await page.goto('/');
  await page.locator('input[type=file]').setInputFiles([
    { name: 'ok.png', mimeType: 'image/png', buffer: makePng(32, 32, 3) },
    { name: 'notes.txt', mimeType: 'text/plain', buffer: Buffer.from('hello world\n') },
  ]);

  await expect(page.locator('.batch-notice')).toContainText('notes.txt');
  await expect(page.getByRole('button', { name: /^Combine 2 images into PDF$/ })).toBeDisabled();
  await page.getByRole('button', { name: /^Remove 1 unsupported$/ }).click();
  await expect(page.locator('.batch-name')).toHaveText(['ok.png']);
  await expect(page.getByRole('button', { name: /^Combine 1 image into PDF$/ })).toBeEnabled();
});

test('multi-image inspection waits for file limits, then sniffs all headers with one worker', async ({ page }) => {
  const workers: string[] = [];
  page.on('worker', (worker) => workers.push(worker.url()));
  await page.goto('/');
  const buffer = makePng(8, 12, 3);
  await page.locator('input[type=file]').setInputFiles(
    Array.from({ length: 101 }, (_, i) => ({ name: `scan-${i}.jpg`, mimeType: 'image/jpeg', buffer })),
  );
  await expect(page.getByRole('alert')).toContainText('limit for one PDF is 100');
  await expect(page.getByRole('button', { name: /^Combine 101 images/ })).toBeDisabled();
  expect(workers).toHaveLength(0);
  await page.getByRole('button', { name: 'Remove scan-100.jpg' }).click();
  await expect(page.getByRole('button', { name: /^Combine 100 images/ })).toBeEnabled();
  await expect(page.locator('.batch-tag', { hasText: 'PNG' })).toHaveCount(100);
  expect(workers).toHaveLength(1);
});

test('multi-image cancellation and failure clear stale statuses and keep the editable order', async ({ page }) => {
  await page.goto('/');
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  await page.route('**/core/worker.ts*', async (route) => {
    await gate;
    await route.continue().catch(() => {});
  }, { times: 1 });
  const buffer = makePng(12, 18, 3);
  await page.locator('input[type=file]').setInputFiles([
    { name: 'valid.png', mimeType: 'image/png', buffer },
    { name: 'truncated.png', mimeType: 'image/png', buffer: buffer.subarray(0, 8) },
  ]);
  const combine = page.getByRole('button', { name: /^Combine 2 images/ });
  try {
    await combine.click();
    await expect(page.locator('.batch-status')).toContainText('image 1 of 2');
    await page.getByRole('button', { name: 'Cancel', exact: true }).click();
  } finally {
    release();
  }
  await expect(page.locator('.batch-st')).toHaveCount(0);
  await expect(page.locator('.batch-name')).toHaveText(['valid.png', 'truncated.png']);
  await page.getByRole('button', { name: 'Edit list' }).click();
  await combine.click();
  await expect(page.getByRole('alert')).toContainText('truncated.png');
  await expect(page.locator('.batch-st')).toHaveText(['Failed']);
  await expect(page.getByRole('button', { name: /^Download/ })).toHaveCount(0);
  await page.getByRole('button', { name: 'Remove truncated.png' }).click();
  await page.getByRole('button', { name: /^Combine 1 image/ }).click();
  await expect(page.getByRole('button', { name: /^Download valid\.pdf/ })).toBeVisible();
});

test('direct print preserves filtered scan data and falls back for alpha', async ({ page }) => {
  await page.goto('/');
  const input = page.locator('input[type=file]');
  const network = watchNetwork(page);
  const image = (name: string, width: number, height: number, value: number) => {
    const head = new Uint8Array([0, 0, 0, width, 0, 0, 0, height, 8, 0, 0, 0, 0]);
    const rows = new Uint8Array((width + 1) * height).fill(value);
    for (let i = 0; i < height; i++) rows[i * (width + 1)] = 0;
    const data = zlibSync(rows);
    const buffer = Buffer.from(pngFile([['IHDR', head], ['IDAT', data]]));
    return { file: { name, buffer, mimeType: 'image/png' }, data };
  };
  const tall = image('first.png', 50, 70, 29);
  const wide = image('second.png', 67, 35, 205);
  await input.setInputFiles([tall.file, wide.file]);
  await page.getByRole('radio', { name: 'A4', exact: true }).check();
  const go = page.getByRole('button', { name: 'Combine 2 images into PDF' });
  await expect(go).toBeEnabled();
  await expect(page.locator('.batch-name')).toHaveCount(2);
  await go.click();
  const getPdf = async () => {
    const ready = page.waitForEvent('download');
    await page.getByRole('button', { name: /Download images\.pdf/ }).click();
    return readFileSync((await (await ready).path())!);
  };
  const pdf = await getPdf();
  await expect(page.locator('.go')).toContainText('preserved without re-encoding');
  expect(network.filter(({ url }) => /\.wasm(?:\?|$)/.test(url))).toEqual([]);
  expect(pdf.includes(tall.data)).toBe(true);
  expect(pdf.includes(wide.data)).toBe(true);
  const doc = mupdf.Document.openDocument(pdf, 'application/pdf');
  try {
    expect(doc.countPages()).toBe(2);
    for (const [i, expected] of [29, 205].entries()) {
      const p = doc.loadPage(i);
      const pix = p.toPixmap(mupdf.Matrix.identity, mupdf.ColorSpace.DeviceGray, false);
      try {
        expect(p.getBounds().slice(2).map(Math.round)).toEqual(i ? [842, 595] : [595, 842]);
        expect(pix.getPixels()[300 * pix.getWidth() + 300]).toBe(expected);
      } finally {
        pix.destroy();
        p.destroy();
      }
    }
  } finally {
    doc.destroy();
  }
  await page.getByRole('button', { name: 'Edit order' }).click();
  await page.getByRole('button', { name: 'Remove second.png' }).click();
  const choose = page.waitForEvent('filechooser');
  await page.getByRole('button', { name: 'Add images' }).click();
  await (await choose).setFiles({
    name: 'alpha.png', mimeType: 'image/png',
    buffer: Buffer.from(encodePng(solidRaster(50, 32, [200, 0, 0, 150]))),
  });
  await go.click();
  const second = mupdf.Document.openDocument(await getPdf(), 'application/pdf');
  try {
    expect(second.countPages()).toBe(2);
    await expect(page.locator('.go')).not.toContainText('preserved without re-encoding');
  } finally {
    second.destroy();
  }
  expect(network.filter(r => r.method !== 'GET' || r.hasBody)).toEqual([]);
});
