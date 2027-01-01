import { placeOnSheet, type Sheet } from '../../core/sheet';
import type { Scan } from './read';

// PDF 1.7, sections 3.3 and 4.8. A page, a drawing and an image object
// per scan. All PDF syntax here is ASCII. Only binary streams are Blobs.
// No labels, paths, timestamps or user text go into PDF objects.
export type PrintPage = Scan & { rotation?: 0 | 90 | 180 | 270 };

export function writeScans(scans: readonly PrintPage[], paper: Sheet): Blob {
  if (scans.length === 0) throw new Error('No pages to write.');
  const parts: BlobPart[] = [];
  const offsets = [0];
  let bytes = 0;
  function put(data: string | Blob) {
    parts.push(data);
    bytes += typeof data === 'string' ? data.length : data.size;
  }
  function object(dictionary: string, stream?: Blob) {
    const n = offsets.length;
    offsets.push(bytes);
    put(`${n} 0 obj\n<< ${dictionary}`);
    if (stream) {
      put(` /Length ${stream.size} >>\nstream\n`);
      put(stream);
      put('\nendstream');
    } else {
      put(' >>');
    }
    put('\nendobj\n');
  }

  put('%PDF-1.7\n%');
  put(new Blob([new Uint8Array([0xe2, 0xe3, 0xcf, 0xd3, 10])]));
  object('/Type /Catalog /Pages 2 0 R');
  const kids = scans.map((_, i) => `${3 + 3 * i} 0 R`);
  object(`/Type /Pages /Kids [${kids.join(' ')}] /Count ${kids.length}`);

  const number = (n: number) => n.toFixed(8);
  for (const scan of scans) {
    const page = offsets.length;
    const { width, height, scale, left, top } = placeOnSheet(scan.width, scan.height, paper);
    const rotation = scan.rotation ? `/Rotate ${scan.rotation} ` : '';
    object(`/Type /Page ${rotation}/Parent 2 0 R /MediaBox [0 0 ${number(width)} ${number(height)}] ` +
      `/Resources << /XObject << /Im ${page + 2} 0 R >> >> /Contents ${page + 1} 0 R`);
    // The top and bottom margins are equal, so top is also the PDF y offset.
    const transform = [scan.width * scale, 0, 0, scan.height * scale, left, top].map(number).join(' ');
    object('', new Blob([`q\n${transform} cm\n/Im Do\nQ\n`]));
    const space = scan.colors === 1 ? '/DeviceGray' : '/DeviceRGB';
    const filter = scan.encoding === 'jpeg'
      ? '/DCTDecode'
      : `/FlateDecode /DecodeParms << /Predictor 15 /Columns ${scan.width} /Colors ${scan.colors} /BitsPerComponent 8 >>`;
    object(`/Type /XObject /Subtype /Image /Width ${scan.width} /Height ${scan.height} ` +
      `/BitsPerComponent 8 /ColorSpace ${space} /Filter ${filter}`, scan.stream);
  }

  const xref = bytes;
  put(`xref\n0 ${offsets.length}\n0000000000 65535 f \n`);
  for (const offset of offsets.slice(1)) put(`${String(offset).padStart(10, '0')} 00000 n \n`);
  put(`trailer\n<< /Size ${offsets.length} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`);
  return new Blob(parts, { type: 'application/pdf' });
}
