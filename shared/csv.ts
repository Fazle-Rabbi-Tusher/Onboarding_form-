// Strict CSV reading for licence imports and safe CSV writing for exports.

export const STOCK_CSV_HEADER = ['vendor', 'sku', 'capacity', 'used', 'source', 'checked_at'] as const;
export type StockCsvRow = Record<(typeof STOCK_CSV_HEADER)[number], string>;

export class CsvError extends Error {
  readonly code: string;
  readonly line: number;
  constructor(code: string, line: number) {
    super(`${code} at line ${line}`);
    this.code = code;
    this.line = line;
  }
}

/**
 * RFC 4180 parsing with no leniency: balanced quotes, no stray quotes inside unquoted fields,
 * no control characters, and every record must have the same number of fields as the header.
 */
export function parseCsv(text: string, maxRows: number): string[][] {
  const input = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let quoted = false;
  let wasQuoted = false;
  let line = 1;
  const pushField = (): void => {
    row.push(field);
    field = '';
    wasQuoted = false;
  };
  const pushRow = (): void => {
    pushField();
    if (!(row.length === 1 && row[0] === '')) {
      rows.push(row);
      if (rows.length > maxRows + 1) throw new CsvError('too_many_rows', line);
    }
    row = [];
  };
  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i] as string;
    const code = ch.charCodeAt(0);
    if (quoted) {
      if (ch === '"') {
        if (input[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          quoted = false;
        }
      } else {
        if (ch === '\n') line += 1;
        if (code < 0x20 && ch !== '\n' && ch !== '\r' && ch !== '\t') throw new CsvError('control_character', line);
        field += ch;
      }
      continue;
    }
    if (ch === '"') {
      if (field !== '' || wasQuoted) throw new CsvError('stray_quote', line);
      quoted = true;
      wasQuoted = true;
    } else if (ch === ',') {
      pushField();
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && input[i + 1] === '\n') i += 1;
      pushRow();
      line += 1;
    } else {
      if (wasQuoted) throw new CsvError('stray_text_after_quote', line);
      if (code < 0x20 && ch !== '\t') throw new CsvError('control_character', line);
      field += ch;
    }
  }
  if (quoted) throw new CsvError('unterminated_quote', line);
  if (field !== '' || row.length > 0 || wasQuoted) pushRow();
  return rows;
}

/** Parses a licence import with exactly the agreed header. Values stay text for the database to judge. */
export function parseStockCsv(text: string): StockCsvRow[] {
  const rows = parseCsv(text, 500);
  const header = rows[0];
  if (!header) throw new CsvError('empty', 1);
  if (header.length !== STOCK_CSV_HEADER.length || header.some((h, i) => h.trim().toLowerCase() !== STOCK_CSV_HEADER[i])) {
    throw new CsvError('header', 1);
  }
  const out: StockCsvRow[] = [];
  rows.slice(1).forEach((cells, index) => {
    if (cells.length !== STOCK_CSV_HEADER.length) throw new CsvError('column_count', index + 2);
    const record = {} as StockCsvRow;
    STOCK_CSV_HEADER.forEach((name, i) => {
      const value = (cells[i] ?? '').trim();
      if (value.length > 200) throw new CsvError('value_too_long', index + 2);
      record[name] = value;
    });
    out.push(record);
  });
  if (out.length === 0) throw new CsvError('empty', 2);
  return out;
}

/**
 * A cell that a spreadsheet could run as a formula is prefixed with an apostrophe, so an
 * exported value can never execute when the file is opened.
 */
export function csvCell(value: unknown): string {
  if (value === null || value === undefined) return '';
  let text = typeof value === 'string' ? value : typeof value === 'object' ? JSON.stringify(value) : String(value);
  // Control characters are removed on purpose.
  // eslint-disable-next-line no-control-regex
  text = text.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, ' ');
  if (/^[\s]*[=+\-@\t\r]/.test(text) && !/^-?\d+(\.\d+)?$/.test(text.trim())) text = `'${text}`;
  return /[",\r\n]/.test(text) || text !== text.trim() ? `"${text.replace(/"/g, '""')}"` : text;
}

export function toCsv(columns: readonly string[], rows: ReadonlyArray<readonly unknown[]>): string {
  const lines = [columns.map(csvCell).join(',')];
  for (const row of rows) lines.push(row.map(csvCell).join(','));
  return `\uFEFF${lines.join('\r\n')}\r\n`;
}
