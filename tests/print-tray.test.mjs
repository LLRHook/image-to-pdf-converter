import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { chromium } from '@playwright/test';
import * as mupdf from 'mupdf';

test('one local HTML file makes rotated printouts and keeps the tray on an import error', async () => {
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({ offline: true, viewport: { width: 320, height: 760 }, acceptDownloads: true });
    const issues = [];
    page.on('request', r => { if (!/^(file|blob|data):/.test(r.url())) issues.push(r.url()); });
    page.on('pageerror', e => issues.push(e.message));
    await page.goto(new URL('../dist/print-tray.html', import.meta.url).href);
    await page.locator('#list li').last().waitFor();
    assert.equal(await page.locator('#list li').count(), 3);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 320);
    await page.locator('#down').click();
    await page.locator('#rotate').click();
    await page.getByRole('radio', { name: /US Letter/ }).check();
    const save = async () => {
      const [download] = await Promise.all([page.waitForEvent('download'), page.locator('#save').click()]);
      return mupdf.Document.openDocument(readFileSync(await download.path()), 'application/pdf');
    };
    const forms = await save();
    try {
      assert.equal(forms.countPages(), 3);
      const rotated = forms.loadPage(1);
      try {
        assert.deepEqual(rotated.getBounds(), [0, 0, 792, 612]);
      } finally {
        rotated.destroy();
      }
    } finally {
      forms.destroy();
    }
    const png = await page.evaluate(() => {
      const image = document.createElement('canvas');
      image.width = 140;
      image.height = 54;
      const context = image.getContext('2d');
      context.fillStyle = 'rgba(255,0,0,0.5)';
      context.fillRect(0, 0, image.width, image.height);
      return image.toDataURL().split(',')[1];
    });
    const image = { name: 'back.png', mimeType: 'image/png', buffer: Buffer.from(png, 'base64') };
    await page.locator('#picker').setInputFiles(image);
    await page.getByText('back.png', { exact: true }).waitFor();
    assert.equal(await page.locator('#list li').count(), 1);
    assert.equal(await page.locator('#again').isVisible(), false);
    const actual = await save();
    try {
      assert.equal(actual.countPages(), 1);
      const sheet = actual.loadPage(0);
      const pix = sheet.toPixmap(mupdf.Matrix.identity, mupdf.ColorSpace.DeviceRGB, false);
      try {
        assert.deepEqual(sheet.getBounds(), [0, 0, 792, 612]);
        const offset = (300 * 792 + 350) * 3;
        const [r, g, b] = pix.getPixels().slice(offset, offset + 3);
        assert.equal(r, 255);
        assert.ok(g >= 126 && g <= 128 && g === b);
      } finally {
        pix.destroy();
        sheet.destroy();
      }
    } finally {
      actual.destroy();
    }
    await page.locator('#picker').setInputFiles([image, { ...image, name: 'missing.png', buffer: Buffer.alloc(0) }]);
    await page.getByRole('alert').waitFor();
    assert.deepEqual(await page.locator('#list b').allTextContents(), ['back.png']);
    assert.deepEqual(issues, []);
  } finally {
    await browser.close();
  }
});
