import { sampleForms } from './sample';
import { placeOnSheet, type Sheet } from '../core/sheet';
import { maxCount, maxInput, maxScanBytes, maxStreams, type Prepared, type Job, type Update } from './shared';

const find = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const button = (id: string) => find<HTMLButtonElement>(id);
const label = (id: string, value: string) => { find(id).textContent = value; };
const picker = find<HTMLInputElement>('picker');
const image = find<HTMLImageElement>('image');
const paper = find('paper');
const stage = find('stage');
const list = find('list');
const again = find<HTMLAnchorElement>('again');
const number = (n: number) => String(n).padStart(2, '0');
const sheets = [...document.querySelectorAll<HTMLInputElement>('input[name=paper]')];
const source = find('engine').textContent!;
const pageCount = () => pages.length + (pages.length === 1 ? ' page' : ' pages');
type Entry = Prepared & { url: string };

let pages: Entry[] = [];
let selected = 0;
let sample = false;
let size: Sheet = 'a4';
let active: Worker | null = null;
let cancelPending: (() => void) | undefined;
let saved: string | undefined;

function resetDownload() {
  if (saved) URL.revokeObjectURL(saved);
  saved = undefined;
  again.hidden = true;
  again.removeAttribute('href');
}

function release() {
  for (const page of pages) URL.revokeObjectURL(page.url);
  pages = [];
  selected = 0;
  sample = false;
}

function status(message: string, problem = '') {
  label('status', message);
  find('error').hidden = !problem;
  label('error', problem);
}

function controls() {
  const busy = active !== null;
  const none = pages.length === 0;
  find('cancel').hidden = !busy;
  for (const radio of sheets) radio.disabled = busy;
  button('choose').disabled = busy;
  button('clear').disabled = busy;
  button('save').disabled = busy || none;
  button('rotate').disabled = button('remove').disabled = busy || none;
  button('up').disabled = busy || selected === 0;
  button('down').disabled = busy || selected >= pages.length - 1;
  for (const node of list.querySelectorAll('button')) node.disabled = busy;
  label('save', none ? 'Save PDF' : 'Save PDF  ·  ' + pageCount());
  label('clear', none ? 'Try sample sheets' : 'Clear tray');
  label('choose', none || sample ? 'Choose scans' : 'Add scans');
}

function fit() {
  const entry = pages[selected];
  if (!entry) return;
  const { width, height, rotation = 0 } = entry.scan;
  const sheet = placeOnSheet(width, height, size);
  const [w, h] = rotation % 180 === 0 ? [sheet.width, sheet.height] : [sheet.height, sheet.width];
  const scale = Math.min(stage.clientWidth / w, stage.clientHeight / h);
  paper.style.width = w * scale + 'px';
  paper.style.height = h * scale + 'px';
  image.style.width = width * sheet.scale * scale + 'px';
  image.style.height = height * sheet.scale * scale + 'px';
  image.style.transform = `translate(-50%, -50%) rotate(${rotation}deg)`;
  label('size', (size === 'a4' ? 'A4' : 'US Letter') + (w > h ? ' · Landscape' : ' · Portrait'));
}

function show() {
  const entry = pages[selected];
  paper.hidden = !entry;
  find('empty').hidden = !!entry;
  label('empty', 'Choose scans or try the sample sheets.');
  for (const [i, btn] of [...list.querySelectorAll('button')].entries()) {
    btn.setAttribute('aria-pressed', String(i === selected));
    btn.querySelector('img')!.style.transform = `rotate(${pages[i]!.scan.rotation ?? 0}deg)`;
  }
  label('number', entry ? 'Sheet ' + (selected + 1) + ' of ' + pages.length : '');
  label('mode', entry ? sample ? 'Sample form' : entry.direct ? 'Direct placement' : 'Browser pixels' : '');
  if (entry) {
    image.alt = 'Preview of ' + entry.label;
    image.src = entry.url;
    fit();
  } else {
    image.removeAttribute('src');
    label('size', '');
  }
  controls();
}

function render() {
  label('source', sample ? 'SAMPLE SHEETS' : 'YOUR IMAGES');
  label('prompt', sample ? 'Choose your own scans to replace these garden forms.' :
    pages.length ? 'Select a page to change its position or rotate it.' : 'Choose or drop still JPEG or PNG images here.');
  const rows = pages.map((entry, i) => {
    const row = document.createElement('li');
    const button = document.createElement('button');
    const num = document.createElement('i');
    num.textContent = number(i + 1);
    const img = document.createElement('img');
    img.src = entry.url;
    img.alt = '';
    const title = document.createElement('b');
    title.textContent = entry.label;
    button.title = entry.label;
    const meta = document.createElement('small');
    meta.textContent = entry.scan.width + ' × ' + entry.scan.height + ' px';
    const text = document.createElement('span');
    text.append(title, meta);
    button.append(num, img, text);
    button.onclick = () => {
      selected = i;
      show();
      status('Selected ' + entry.label + ' · Page ' + (i + 1));
    };
    row.append(button);
    return row;
  });
  list.replaceChildren(...rows);
  show();
  const row = rows[selected];
  if (row) {
    const y = row.getBoundingClientRect().top - list.getBoundingClientRect().top;
    if (y < 0) list.scrollTop += y - 4;
    else if (y + row.clientHeight > list.clientHeight) list.scrollTop += y + row.clientHeight - list.clientHeight + 4;
  }
}

function stop() {
  cancelPending?.();
  cancelPending = undefined;
  active?.terminate();
  active = null;
  controls();
}

type Request = { type: 'samples' } | { type: 'add'; files: File[]; used: number } | Extract<Job, { type: 'print' }>;

// Read one file asynchronously, transferring the bytes instead of copying
// the entire selection. No canvas or file conversion runs on this thread.
function run(worker: Worker, job: Job, transfer: Transferable[] = []) {
  return new Promise<Exclude<Update, { type: 'error' }>>((resolve, reject) => {
    cancelPending = () => reject(new Error('Cancelled'));
    worker.onmessage = ({ data }: MessageEvent<Update>) => {
      cancelPending = undefined;
      if (data.type === 'error') reject(new Error(data.label));
      else resolve(data);
    };
    worker.onmessageerror = worker.onerror = () => {
      cancelPending = undefined;
      reject(new Error('Could not finish. Try fewer pages or a current browser.'));
    };
    worker.postMessage(job, transfer);
  });
}

async function checkPreview(page: Prepared) {
  const img = new Image();
  img.src = URL.createObjectURL(page.preview);
  try {
    await img.decode();
    if (img.naturalWidth !== page.scan.width || img.naturalHeight !== page.scan.height) {
      throw new Error('The preview dimensions do not match the scan.');
    }
  } finally {
    URL.revokeObjectURL(img.src);
  }
}

async function start(job: Request) {
  if (active) return;
  status(job.type === 'print' ? 'Building your PDF…' : 'Preparing pages…');
  let worker: Worker | null = null;
  let item = '';
  const url = URL.createObjectURL(new Blob([source], { type: 'text/javascript' }));
  try {
    active = worker = new Worker(url, { name: 'print-tray' });
    controls();
    const next: Prepared[] = [];
    if (job.type === 'print') {
      const response = await run(worker, job);
      if (active !== worker || response.type !== 'pdf') return;
      resetDownload();
      saved = URL.createObjectURL(response.output);
      again.href = saved;
      again.download = sample ? 'seed-exchange.pdf' : 'print-tray.pdf';
      again.hidden = false;
      status(`${pageCount()} · ${Math.ceil(response.output.size / 1024).toLocaleString()} KiB · PDF ready`);
      again.click();
      return;
    }
    if (job.type === 'samples') {
      const forms = await sampleForms();
      if (active !== worker) return;
      const response = await run(worker, { type: 'samples', forms }, forms.map(form => form.pixels.data.buffer));
      if (response.type === 'ready') next.push(...response.pages);
    } else {
      let total = job.used;
      for (const [i, file] of job.files.entries()) {
        item = file.name;
        status(`Reading ${i + 1} of ${job.files.length} · ${item}`);
        if (file.size > maxScanBytes) throw new Error('Each scan must be 32 MiB or smaller.');
        const buffer = await file.arrayBuffer();
        if (active !== worker) return;
        const response = await run(worker, { type: 'prepare', name: item, buffer }, [buffer]);
        if (active !== worker || response.type !== 'ready') return;
        const page = response.pages[0]!;
        total += page.scan.stream.size;
        if (total > maxStreams) throw new Error('Prepared pages exceed 256 MiB. Try a smaller set.');
        if (typeof OffscreenCanvas !== 'function') await checkPreview(page);
        if (active !== worker) return;
        next.push(page);
      }
    }
    if (active !== worker) return;
    resetDownload();
    if (sample || job.type === 'samples') release();
    selected = pages.length;
    pages.push(...next.map(page => ({ ...page, url: URL.createObjectURL(page.preview) })));
    sample = job.type === 'samples';
    render();
    status(sample ? 'Try rotating a sample page or changing the paper size.' : pageCount() + ' ready to print.');
  } catch (error) {
    if (active !== worker) return;
    show();
    const text = error instanceof Error ? error.message : 'Could not prepare the pages.';
    status(pages.length ? 'The tray is unchanged.' : 'No pages added.', item ? item + ' · ' + text : text);
  } finally {
    if (active === worker) stop();
    URL.revokeObjectURL(url);
  }
}

function add(files: File[]) {
  if (active || files.length === 0) return;
  const existing = sample ? [] : pages;
  const total = existing.reduce((sum, e) => sum + e.inputBytes, 0) + files.reduce((sum, f) => sum + f.size, 0);
  if (existing.length + files.length > maxCount || total > maxInput) {
    status('The tray is unchanged.', 'Choose up to 100 files totaling 256 MiB or less.');
    return;
  }
  start({ type: 'add', files, used: existing.reduce((sum, e) => sum + e.scan.stream.size, 0) });
}

function move(by: number) {
  const next = selected + by;
  const page = pages[selected];
  if (!page || next < 0 || next >= pages.length) return;
  resetDownload();
  pages.splice(selected, 1);
  pages.splice(next, 0, page);
  selected = next;
  render();
  status('Moved ' + page.label + ' to page ' + (next + 1) + '.');
}

button('up').onclick = () => move(-1);
button('down').onclick = () => move(1);
button('rotate').onclick = () => {
  resetDownload();
  const scan = pages[selected]!.scan;
  scan.rotation = ((scan.rotation ?? 0) + 90) % 360 as typeof scan.rotation;
  show();
  status(`Page ${selected + 1} rotated clockwise to ${scan.rotation}°.`);
};
button('remove').onclick = () => {
  resetDownload();
  const [entry] = pages.splice(selected, 1);
  URL.revokeObjectURL(entry!.url);
  selected = Math.max(0, Math.min(selected, pages.length - 1));
  if (!pages.length) sample = false;
  render();
  status('Removed ' + entry!.label + '.');
};
button('clear').onclick = () => {
  if (!pages.length) return start({ type: 'samples' });
  resetDownload();
  release();
  render();
  status('Tray cleared. Your original files are unchanged.');
};
button('choose').onclick = () => picker.click();
picker.onchange = () => {
  add([...(picker.files ?? [])]);
  picker.value = '';
};
for (const radio of sheets) {
  radio.onchange = () => {
    if (!radio.checked) return;
    size = radio.value === 'a4' ? 'a4' : 'letter';
    resetDownload();
    show();
    status('Paper changed to ' + (size === 'a4' ? 'A4.' : 'US Letter.'));
  };
}
button('save').onclick = () => start({ type: 'print', scans: pages.map(entry => entry.scan), paper: size });
button('cancel').onclick = () => {
  stop();
  show();
  status('Cancelled. The tray is unchanged.');
};
document.ondragover = e => e.preventDefault();
document.ondrop = e => {
  e.preventDefault();
  if (e.dataTransfer) add([...e.dataTransfer.files]);
};
new ResizeObserver(fit).observe(stage);
start({ type: 'samples' });
