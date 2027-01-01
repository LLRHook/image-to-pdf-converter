// Build a single offline file. The regular Vite app remains independent.
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { build } from 'vite';

const root = new URL('../', import.meta.url);
const read = path => readFile(new URL('src/print/' + path, root), 'utf8');

async function compile(name) {
  const entry = fileURLToPath(new URL('src/print/' + name + '.ts', root));
  const result = await build({
    configFile: false, publicDir: false, logLevel: 'error', root: fileURLToPath(root),
    build: {
      target: 'es2023', write: false, minify: 'oxc',
      lib: { entry, name: 'PrintTray', formats: ['iife'], fileName: name },
    },
  });
  const output = (Array.isArray(result) ? result[0] : result).output;
  if (output.length !== 1 || output[0].type !== 'chunk' || output[0].imports.length || output[0].dynamicImports.length) {
    throw new Error('Expected a single self-contained script for ' + name);
  }
  return output[0].code.replace(/<\/script/gi, '<\\/script');
}

const css = await read('tray.css');
const worker = await compile('worker');
const app = await compile('tray');
const html = (await read('index.html')).replace('/* TRAY_STYLES */', () => css)
  .replace('/* TRAY_WORKER */', () => worker)
  .replace('/* TRAY_APP */', () => app);
if (!html.includes(worker) || !html.includes(app) || !html.includes(css)) throw new Error('Missing inline asset');
const out = new URL('dist/', root);
await mkdir(out, { recursive: true });
await writeFile(new URL('print-tray.html', out), html);
// When invoked after the normal build, include this file in the size index.
const index = new URL('asset-sizes.json', out);
const sizes = await readFile(index, 'utf8').catch(error => {
  if (error.code !== 'ENOENT') throw error;
});
if (sizes) {
  await writeFile(index, JSON.stringify({ ...JSON.parse(sizes), 'print-tray.html': Buffer.byteLength(html) }));
}
console.log(`Print tray · ${Buffer.byteLength(html)} bytes`);
