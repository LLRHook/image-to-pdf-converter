/**
 * Streaming ZIP collector built on fflate. Entries can be added whole (e.g.
 * rendered PDF pages) or streamed chunk-by-chunk (e.g. large CSV/TSV sheets)
 * without keeping uncompressed copies of previous entries in memory.
 */
import { Zip, ZipDeflate, ZipPassThrough } from 'fflate';

export interface ZipEntryWriter {
  push(chunk: Uint8Array, final?: boolean): void;
}

export class ZipBuilder {
  private chunks: Uint8Array[] = [];
  private zip: Zip;
  private done = false;
  size = 0;

  constructor() {
    this.zip = new Zip((err, chunk) => {
      if (err) throw err;
      this.chunks.push(chunk);
      this.size += chunk.length;
    });
  }

  /** Open an entry for incremental streaming writes; finish with `push(chunk, true)`. */
  open(name: string, compress: boolean): ZipEntryWriter {
    const entry = compress ? new ZipDeflate(name, { level: 6 }) : new ZipPassThrough(name);
    this.zip.add(entry);
    return {
      push(chunk: Uint8Array, final = false) {
        entry.push(chunk, final);
      },
    };
  }

  /** Add an already-complete entry in one call. */
  add(name: string, data: Uint8Array, compress: boolean) {
    this.open(name, compress).push(data, true);
  }

  finish(): Blob {
    if (!this.done) {
      this.zip.end();
      this.done = true;
    }
    const blob = new Blob(this.chunks as BlobPart[], { type: 'application/zip' });
    this.chunks = [];
    return blob;
  }
}
