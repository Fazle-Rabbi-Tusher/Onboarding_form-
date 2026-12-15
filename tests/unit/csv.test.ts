import { describe, expect, it } from 'vitest';
import { CsvError, STOCK_CSV_HEADER, csvCell, parseCsv, parseStockCsv, toCsv } from '../../shared/csv.ts';

/** Runs a parse and returns the CsvError it must throw. */
function refusal(run: () => unknown): CsvError {
  try {
    run();
  } catch (error) {
    if (error instanceof CsvError) return error;
    throw error;
  }
  throw new Error('the input was accepted');
}

const HEADER = STOCK_CSV_HEADER.join(',');

describe('parseCsv', () => {
  it('reads plain records and both line ending styles', () => {
    expect(parseCsv('a,b\r\n1,2\n3,4', 10)).toEqual([['a', 'b'], ['1', '2'], ['3', '4']]);
  });

  it('reads quoted fields with commas, doubled quotes and embedded newlines', () => {
    const rows = parseCsv('name,note\n"Smith, Jo","said ""hi""\nthen left"\n', 10);
    expect(rows).toEqual([['name', 'note'], ['Smith, Jo', 'said "hi"\nthen left']]);
  });

  it('keeps an empty quoted field and a trailing empty field', () => {
    expect(parseCsv('a,"",c\n1,2,\n', 10)).toEqual([['a', '', 'c'], ['1', '2', '']]);
  });

  it('drops a leading byte order mark', () => {
    expect(parseCsv('﻿a,b\n1,2', 10)).toEqual([['a', 'b'], ['1', '2']]);
  });

  it('skips blank lines', () => {
    expect(parseCsv('a\n\n\nb\n', 10)).toEqual([['a'], ['b']]);
  });

  it('allows a tab inside a field', () => {
    expect(parseCsv('a\tb,c', 10)).toEqual([['a\tb', 'c']]);
  });

  it('refuses a stray quote inside an unquoted field', () => {
    expect(refusal(() => parseCsv('a,b"c\n', 10)).code).toBe('stray_quote');
  });

  it('refuses text after a closing quote', () => {
    expect(refusal(() => parseCsv('"ab"c,d\n', 10)).code).toBe('stray_text_after_quote');
  });

  it('refuses an unterminated quote and reports the line it reached', () => {
    const error = refusal(() => parseCsv('a,b\n1,"open\nstill open', 10));
    expect(error.code).toBe('unterminated_quote');
    expect(error.line).toBe(3);
  });

  it('refuses control characters, quoted or not', () => {
    expect(refusal(() => parseCsv('a\u0001b', 10)).code).toBe('control_character');
    expect(refusal(() => parseCsv('"a\u0007b"', 10)).code).toBe('control_character');
  });

  it('refuses more rows than allowed, counting the header separately', () => {
    expect(parseCsv('h\n1\n2\n3', 3)).toHaveLength(4);
    const error = refusal(() => parseCsv('h\n1\n2\n3\n4', 3));
    expect(error.code).toBe('too_many_rows');
  });

  it('carries the code and line in the error message', () => {
    const error = refusal(() => parseCsv('ok\nbad"quote', 10));
    expect(error.message).toBe('stray_quote at line 2');
  });
});

describe('parseStockCsv', () => {
  const good = `${HEADER}\nBluebeam,BB-COMPLETE,100,92,portal,2026-12-01\n`;

  it('reads the agreed header into named, trimmed text values', () => {
    expect(parseStockCsv(good.replace('BB-COMPLETE', '  BB-COMPLETE  '))).toEqual([
      { vendor: 'Bluebeam', sku: 'BB-COMPLETE', capacity: '100', used: '92', source: 'portal', checked_at: '2026-12-01' },
    ]);
  });

  it('accepts a header that differs only in case and spacing', () => {
    const header = STOCK_CSV_HEADER.map((h) => ` ${h.toUpperCase()} `).join(',');
    expect(parseStockCsv(`${header}\na,b,1,0,s,2026-01-01`)).toHaveLength(1);
  });

  it('refuses a different header, an empty file and a file with no records', () => {
    expect(refusal(() => parseStockCsv('vendor,sku\na,b')).code).toBe('header');
    expect(refusal(() => parseStockCsv('')).code).toBe('empty');
    expect(refusal(() => parseStockCsv(`${HEADER}\n`)).code).toBe('empty');
  });

  it('refuses a record with the wrong number of fields and names its line', () => {
    const error = refusal(() => parseStockCsv(`${HEADER}\na,b,1,0,s,2026-01-01\na,b,1\n`));
    expect(error.code).toBe('column_count');
    expect(error.line).toBe(3);
  });

  it('refuses a value over 200 characters', () => {
    const long = 'x'.repeat(201);
    expect(refusal(() => parseStockCsv(`${HEADER}\n${long},b,1,0,s,2026-01-01`)).code).toBe('value_too_long');
  });

  it('accepts 500 records and refuses 501', () => {
    const line = 'a,b,1,0,s,2026-01-01';
    expect(parseStockCsv(`${HEADER}\n${Array(500).fill(line).join('\n')}`)).toHaveLength(500);
    expect(refusal(() => parseStockCsv(`${HEADER}\n${Array(501).fill(line).join('\n')}`)).code).toBe('too_many_rows');
  });
});

describe('csvCell and toCsv', () => {
  it('writes blanks for null and undefined, and text for numbers, booleans and objects', () => {
    expect(csvCell(null)).toBe('');
    expect(csvCell(undefined)).toBe('');
    expect(csvCell(42)).toBe('42');
    expect(csvCell(true)).toBe('true');
    expect(csvCell({ a: 1 })).toBe('"{""a"":1}"');
  });

  it('quotes commas, quotes, newlines and surrounding spaces', () => {
    expect(csvCell('a,b')).toBe('"a,b"');
    expect(csvCell('say "hi"')).toBe('"say ""hi"""');
    expect(csvCell('two\nlines')).toBe('"two\nlines"');
    expect(csvCell(' padded ')).toBe('" padded "');
  });

  it.each(['=SUM(A1:A2)', '+61 2 9999 0000', '-1+1', '@cmd', '\tTAB', '  =hidden'])(
    'neutralises a cell a spreadsheet could run as a formula: %j',
    (value) => {
      const cell = csvCell(value);
      const inner = cell.startsWith('"') ? cell.slice(1, -1) : cell;
      expect(inner.startsWith("'")).toBe(true);
    },
  );

  it('leaves plain negative and decimal numbers alone', () => {
    expect(csvCell('-12')).toBe('-12');
    expect(csvCell('-3.5')).toBe('-3.5');
    expect(csvCell(-7)).toBe('-7');
  });

  it('replaces control characters with spaces', () => {
    expect(csvCell('a\u0000b\u001fc\u007fd')).toBe('a b c d');
  });

  it('writes a byte order mark, CRLF line endings and a final line break', () => {
    const text = toCsv(['name', 'count'], [['Jo', 1], ['=bad', null]]);
    expect(text).toBe("﻿name,count\r\nJo,1\r\n'=bad,\r\n");
  });

  it('round-trips through the strict reader', () => {
    const rows = [['Smith, Jo', 'said "hi"\nlater'], ['plain', '']];
    expect(parseCsv(toCsv(['a', 'b'], rows), 10)).toEqual([['a', 'b'], ...rows]);
  });
});
