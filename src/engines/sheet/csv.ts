import Papa from 'papaparse';
import { fmtN } from '../../core/structure/text';
import { type Cell, type Table, LIMITS, assertCells, cellText } from './model';

export const DELIM = { csv: ',', tsv: '\t' } as const;

/**
 * Parse delimited text into rows of strings. Streams in ~4 MB chunks so
 * progress is the real fraction of the text consumed. CSV auto-detects
 * `, ; | tab`; TSV is always tab. Rows may be ragged (kept as they are).
 */
export function parseDelimited(
  text: string,
  kind: 'csv' | 'tsv',
  onProgress: (fraction: number) => void,
  limits: { rows?: number; target?: string } = {},
): { rows: string[][]; delimiter: string; cols: number } {
  const rows: string[][] = [];
  let delimiter: string = DELIM[kind];
  let error: string | null = null;
  let widestRow = 0;
  const total = text.length || 1;
  const config = {
    delimiter: kind === 'tsv' ? '\t' : '',
    delimitersToGuess: [',', ';', '\t', '|'],
    skipEmptyLines: true,
    chunkSize: 4 * 1024 * 1024,
    chunk: (res: Papa.ParseResult<string[]>, parser: Papa.Parser) => {
      delimiter = res.meta.delimiter || delimiter;
      const data = res.data;
      for (let i = 0; i < data.length; i++) {
        const r = data[i]!;
        if (r.length > widestRow) widestRow = r.length;
        rows.push(r);
      }
      if (limits.rows && rows.length > limits.rows) {
        error = `The file has more than ${fmtN(limits.rows)} rows, which ${limits.target ?? 'the target format'} cannot hold. Nothing was cut off: choose CSV or JSON, or split the file.`;
        parser.abort();
        return;
      }
      if (widestRow > 0 && rows.length * widestRow > LIMITS.cells) {
        error = `The file is too large to convert in the browser (more than ${fmtN(LIMITS.cells)} cells).`;
        parser.abort();
        return;
      }
      onProgress(Math.min(1, res.meta.cursor / total));
    },
  };
  // PapaParse streams a string in chunks when `chunk` is set; its typings only declare that for files.
  Papa.parse(text, config as unknown as Papa.ParseConfig<string[]>);
  if (error) throw new Error(error);
  if (rows.length === 0) throw new Error('The file has no rows.');
  assertCells(rows.length, widestRow, 'The file');
  return { rows, delimiter, cols: widestRow };
}

const FORMULA_START = /^[=+\-@\t\r]/;
const PLAIN_NUMBER = /^[-+]?\d+(\.\d+)?$/;

/** Text of one cell; with `escapeFormulae`, text a spreadsheet would run as a formula gets a leading apostrophe. */
function cellString(c: Cell, escapeFormulae: boolean): string {
  const s = cellText(c);
  if (escapeFormulae && typeof c === 'string' && FORMULA_START.test(s) && !PLAIN_NUMBER.test(s)) return "'" + s;
  return s;
}

/**
 * Quote one delimited field matching PapaParse's `unparse(..., { quotes: false })`
 * rules: quote when containing the delimiter, `"`, `\r`, `\n`, BOM, or leading/trailing space.
 */
function formatField(s: string, delimiter: string): string {
  const len = s.length;
  if (len === 0) return '';
  let needsQuotes = s.charCodeAt(0) === 32 || s.charCodeAt(len - 1) === 32;
  let hasQuote = false;
  const dCode = delimiter.charCodeAt(0);
  if (!needsQuotes) {
    for (let i = 0; i < len; i++) {
      const ch = s.charCodeAt(i);
      if (ch === 34) {
        needsQuotes = true;
        hasQuote = true;
        break;
      }
      if (ch === dCode || ch === 10 || ch === 13 || ch === 0xfeff) {
        needsQuotes = true;
      }
    }
  } else {
    hasQuote = s.includes('"');
  }
  if (!needsQuotes) return s;
  return `"${hasQuote ? s.replace(/"/g, '""') : s}"`;
}

/** Zero-allocation scan for any non-ASCII character across tables (used for CSV BOM auto-detection). */
export function tablesHaveNonAscii(tables: readonly Table[]): boolean {
  for (const t of tables) {
    const rows = t.rows;
    for (let r = 0; r < rows.length; r++) {
      const row = rows[r]!;
      for (let c = 0; c < row.length; c++) {
        const cell = row[c];
        if (typeof cell !== 'string') continue;
        for (let i = 0; i < cell.length; i++) {
          if (cell.charCodeAt(i) > 127) return true;
        }
      }
    }
  }
  return false;
}

/** Maximum buffered characters before flushing a delimited text chunk (bounds string size on wide tables). */
const MAX_CHUNK_CHARS = 1024 * 1024;

/**
 * Stream a table as delimited text chunks (up to 5,000 rows or ~1 MiB per chunk) so callers
 * can write straight into a Blob or a streaming ZIP without holding all sheets in RAM or
 * exceeding V8 string length limits on wide tables.
 */
export function forEachDelimitedChunk(
  table: Table,
  delimiter: string,
  newline: string,
  escapeFormulae: boolean,
  onRows: (n: number) => void,
  onChunk: (chunk: string) => void,
): void {
  const rows = table.rows;
  if (rows.length === 0) return;
  const BATCH = 5000;
  const lines: string[] = [];
  let lineChars = 0;
  const flush = () => {
    if (lines.length === 0) return;
    const count = lines.length;
    onChunk(lines.join(newline) + newline);
    lines.length = 0;
    lineChars = 0;
    onRows(count);
  };
  for (let r = 0; r < rows.length; r++) {
    const row = rows[r]!;
    const len = row.length;
    let line: string;
    if (len === 0) {
      line = '';
    } else if (len === 1) {
      line = formatField(cellString(row[0]!, escapeFormulae), delimiter);
    } else {
      const fields = new Array<string>(len);
      for (let c = 0; c < len; c++) fields[c] = formatField(cellString(row[c]!, escapeFormulae), delimiter);
      line = fields.join(delimiter);
    }
    const pieceLen = line.length + newline.length;
    if (lines.length > 0 && lineChars + pieceLen > MAX_CHUNK_CHARS) flush();
    lines.push(line);
    lineChars += pieceLen;
    if (lines.length >= BATCH || lineChars >= MAX_CHUNK_CHARS) flush();
  }
  flush();
}

/** Serialize a table as delimited text; progress is rows written / `totalRows`. */
export function serializeDelimited(
  table: Table,
  delimiter: string,
  newline: string,
  escapeFormulae: boolean,
  onRows: (n: number) => void,
): string[] {
  const parts: string[] = [];
  forEachDelimitedChunk(table, delimiter, newline, escapeFormulae, onRows, (chunk) => parts.push(chunk));
  return parts;
}

