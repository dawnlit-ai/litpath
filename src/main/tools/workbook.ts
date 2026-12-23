import { open, readFile } from 'node:fs/promises';
import { basename, dirname, extname, join, posix } from 'node:path';
import { inflateRawSync } from 'node:zlib';
import { builtInFormat, type NumberFormat, numberFormat } from './numberFormat';
import { attribute, tags, textAt } from './xml';

/**
 * A workbook an email carries, as CSV for a run whose only file tool is Read,
 * which cannot open one. Each cell reads as the sheet shows it rather than as
 * it is stored — 51% rather than 0.51, a date rather than a count of days —
 * since a rate sheet's figures mean what their format says. Read here with
 * nothing but zlib: the file is from outside, and so is kept to what is needed.
 */

/** The workbooks read here, both a zip of XML parts. `.xls` and `.xlsb` are binary and are not. */
export const WORKBOOK_EXTENSIONS = ['.xlsx', '.xlsm'];

/** A part past this is refused rather than inflated: no real sheet comes near it, and a zip bomb does. */
const MAX_PART_BYTES = 64 * 1024 * 1024;

/**
 * And so is a workbook past any of these, all its sheets together. A few kilobytes are
 * enough to number a row a billion, or to list one sheet a hundred thousand times, and
 * a reader that makes room for it all freezes the app or takes it down.
 */
const MAX_BYTES = 128 * 1024 * 1024;
/** Blank rows count, and the blank cells before a value. */
const MAX_CELLS = 10_000_000;
const MAX_CHARS = 64 * 1024 * 1024;
const MAX_SHEETS = 1_000;

/** As many cell styles as Excel allows. */
const MAX_STYLES = 65_536;

/** A running total that refuses the workbook once it passes `max`. */
function allowance(max: number): (used: number) => void {
    let left = max;
    return (used) => {
        left -= used;
        if (left < 0) throw new Error('it is too large to read');
    };
}

export interface CsvSheet {
    sheet: string;
    path: string;
    /** Rows holding a value. */
    rows: number;
}

/**
 * Writes each visible sheet of the workbook at `path` beside it as CSV: `rates.csv`
 * for a workbook of one sheet, `rates - Mobile.csv` and so on for more. A name
 * already taken gets a number rather than being written over.
 */
export async function saveWorkbookAsCsv(path: string): Promise<{ sheets: CsvSheet[]; hidden: string[] }> {
    const workbook = readWorkbook(await readFile(path));
    const stem = basename(path, extname(path));
    const one = workbook.sheets.length === 1;
    const sheets: CsvSheet[] = [];
    for (const {name, rows} of workbook.sheets) {
        const file = await writeNew(dirname(path), one ? stem : `${stem} - ${fileSafe(name)}`, '.csv', toCsv(rows));
        sheets.push({sheet: name, path: file, rows: rows.filter((row) => row.length > 0).length});
    }
    return {sheets, hidden: workbook.hidden};
}

async function writeNew(dir: string, stem: string, extension: string, content: string): Promise<string> {
    for (let n = 1; ; n++) {
        const path = join(dir, `${stem}${n === 1 ? '' : ` (${n})`}${extension}`);
        try {
            const handle = await open(path, 'wx');
            try {
                await handle.writeFile(content, 'utf8');
            } finally {
                await handle.close();
            }
            return path;
        } catch (e) {
            if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
        }
    }
}

function fileSafe(name: string): string {
    return name.replace(/[\\/:*?"<>|\0]/g, '_').trim() || 'sheet';
}

/** Line N is row N and field N is column N, so a figure can be traced to its cell. */
function toCsv(rows: string[][]): string {
    const field = (text: string): string => (/[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text);
    return rows.map((row) => row.map(field).join(',')).join('\n') + '\n';
}

// ── The zip ──────────────────────────────────────────────────────────────

/** A part of the zip by name, inflated, or undefined when there is none. */
type Parts = (name: string) => string | undefined;

function zipParts(file: Buffer): Parts {
    // The directory's end record: 22 bytes, then a comment of up to 64 KB.
    let end = -1;
    for (let i = file.length - 22; i >= Math.max(0, file.length - 22 - 0xffff); i--) {
        if (file.readUInt32LE(i) === 0x06054b50) {
            end = i;
            break;
        }
    }
    if (end < 0) {
        // A password-protected workbook is an OLE file with the zip encrypted inside.
        throw new Error(
            file.length >= 4 && file.readUInt32LE(0) === 0xe011cfd0
                ? 'it is protected with a password, or is an .xls under another name'
                : 'it is not a zip, as a workbook is',
        );
    }

    const entries = new Map<string, { method: number; start: number; size: number; declared: number }>();
    let at = file.readUInt32LE(end + 16);
    for (let n = file.readUInt16LE(end + 10); n > 0; n--) {
        if (at + 46 > file.length || file.readUInt32LE(at) !== 0x02014b50) throw new Error('its zip directory is damaged');
        const encrypted = (file.readUInt16LE(at + 8) & 1) === 1;
        const method = file.readUInt16LE(at + 10);
        const size = file.readUInt32LE(at + 20);
        const declared = file.readUInt32LE(at + 24);
        const nameLength = file.readUInt16LE(at + 28);
        const local = file.readUInt32LE(at + 42);
        const name = file.toString('utf8', at + 46, at + 46 + nameLength);
        at += 46 + nameLength + file.readUInt16LE(at + 30) + file.readUInt16LE(at + 32);
        if (encrypted || local + 30 > file.length || file.readUInt32LE(local) !== 0x04034b50) continue;
        const start = local + 30 + file.readUInt16LE(local + 26) + file.readUInt16LE(local + 28);
        // Part names are case-insensitive in a workbook.
        entries.set(name.toLowerCase(), {method, start, size, declared});
    }

    const spendBytes = allowance(MAX_BYTES);
    return (name) => {
        const entry = entries.get(name.toLowerCase());
        if (!entry) return undefined;
        if (entry.declared > MAX_PART_BYTES) throw new Error(`${name} is too large to read`);
        let part = file.subarray(entry.start, entry.start + entry.size);
        if (entry.method === 8) {
            try {
                // Capped as well, since the size a zip declares is only its say-so.
                part = inflateRawSync(part, {maxOutputLength: MAX_PART_BYTES});
            } catch {
                throw new Error(`${name} is damaged or too large to read`);
            }
        } else if (entry.method !== 0) {
            throw new Error(`${name} is compressed in a way this reader does not know`);
        }
        // At each read, since a workbook can list one sheet many times.
        spendBytes(part.length);
        return part.toString('utf8');
    };
}

// ── The workbook ─────────────────────────────────────────────────────────

/** The allowances a sheet's cells, and the characters in them, count towards. */
type Spend = Record<'cells' | 'chars', (used: number) => void>;

interface Sheet {
    name: string;
    /** Row N at index N - 1, column N at index N - 1; a row with no value is empty. */
    rows: string[][];
}

/** What a cell needs of the rest of its workbook. */
interface Workbook {
    /** The texts that cells refer to by number. */
    strings: string[];
    /** How each cell style shows a number, by the index a cell's `s` gives. */
    formatOf: (style: number) => NumberFormat;
}

function readWorkbook(file: Buffer): { sheets: Sheet[]; hidden: string[] } {
    const parts = zipParts(file);
    const book = relationships(parts, '').find((r) => r.type.endsWith('/officeDocument'))?.target ?? 'xl/workbook.xml';
    const bookXml = parts(book);
    if (bookXml === undefined) throw new Error('it holds no workbook');

    const related = relationships(parts, book);
    const partOfType = (type: string): string => {
        const target = related.find((r) => r.type.endsWith(type))?.target;
        return (target === undefined ? undefined : parts(target)) ?? '';
    };
    const workbook: Workbook = {
        strings: sharedStrings(partOfType('/sharedStrings')),
        formatOf: cellFormats(partOfType('/styles'), isDate1904(bookXml)),
    };

    // A chart sheet is not among them: it holds no cells.
    const worksheets = new Map(related.filter((r) => r.type.endsWith('/worksheet')).map((r) => [r.id, r.target]));
    const spend = {sheets: allowance(MAX_SHEETS), cells: allowance(MAX_CELLS), chars: allowance(MAX_CHARS)};
    const sheets: Sheet[] = [];
    const hidden: string[] = [];
    for (const tag of tags(bookXml)) {
        const target = tag.name === 'sheet' ? worksheets.get(attribute(tag, 'id') ?? '') : undefined;
        if (target === undefined) continue;
        spend.sheets(1);
        const name = attribute(tag, 'name') ?? '';
        const state = attribute(tag, 'state');
        if (state === 'hidden' || state === 'veryHidden') {
            hidden.push(name);
            continue;
        }
        const xml = parts(target);
        if (xml !== undefined) sheets.push({name, rows: sheetRows(xml, workbook, spend)});
    }
    return {sheets, hidden};
}

/** What a part links to, by its `_rels` file: resolved to part names. */
function relationships(parts: Parts, part: string): { id: string; type: string; target: string }[] {
    const dir = posix.dirname(part);
    const found: { id: string; type: string; target: string }[] = [];
    for (const tag of tags(parts(posix.join(dir, '_rels', `${posix.basename(part)}.rels`)) ?? '')) {
        const target = tag.name === 'Relationship' ? attribute(tag, 'Target') : undefined;
        if (!target || attribute(tag, 'TargetMode') === 'External') continue;
        found.push({
            id: attribute(tag, 'Id') ?? '',
            type: attribute(tag, 'Type') ?? '',
            target: target.startsWith('/') ? target.slice(1) : posix.normalize(posix.join(dir, target)),
        });
    }
    return found;
}

/** Whether the workbook counts its days from 1904, as old ones from a Mac do. */
function isDate1904(bookXml: string): boolean {
    for (const tag of tags(bookXml)) {
        if (tag.name === 'workbookPr') return ['1', 'true'].includes(attribute(tag, 'date1904') ?? '');
    }
    return false;
}

/** Each string's text: every run of it, less the phonetic guide. */
function sharedStrings(xml: string): string[] {
    const strings: string[] = [];
    let text = '';
    let isPhonetic = false;
    for (const tag of tags(xml)) {
        if (tag.name === 'rPh') isPhonetic = !tag.closing && !tag.empty;
        else if (tag.name === 't' && !tag.closing && !tag.empty && !isPhonetic) text += textAt(xml, tag.end);
        else if (tag.name === 'si' && (tag.closing || tag.empty)) {
            strings.push(readEscapes(text));
            text = '';
        }
    }
    return strings;
}

/** How each cell style shows a number, each format worked out when a cell first needs it. */
function cellFormats(xml: string, date1904: boolean): Workbook['formatOf'] {
    const custom = new Map<number, string>();
    const styles: number[] = [];
    let isCellStyle = false;
    for (const tag of tags(xml)) {
        if (tag.name === 'cellXfs') {
            // The styles of tables and conditional formatting come next, with formats
            // of their own that can have the same ids.
            if (tag.closing) break;
            isCellStyle = !tag.empty;
        } else if (tag.name === 'numFmt' && !tag.closing) {
            custom.set(Number(attribute(tag, 'numFmtId')), attribute(tag, 'formatCode') ?? '');
        } else if (tag.name === 'xf' && !tag.closing && isCellStyle && styles.length < MAX_STYLES) {
            styles.push(Number(attribute(tag, 'numFmtId') ?? 0));
        }
    }
    const formats = new Map<number, NumberFormat>();
    return (style) => {
        const id = styles[style] ?? 0;
        const format = formats.get(id) ?? numberFormat(custom.get(id) ?? builtInFormat(id), date1904);
        formats.set(id, format);
        return format;
    };
}

function sheetRows(xml: string, workbook: Workbook, spend: Spend): string[][] {
    const rows: string[][] = [];
    let row = 0;
    let cells: string[] = [];
    let column = 0;
    let type = 'n';
    let style = 0;
    /** An inline string's text, as its runs are read. */
    let inline = '';
    let isPhonetic = false;

    const put = (value: string): void => {
        const text = value.trim();
        if (!text || column === 0) return;
        spend.chars(text.length);
        cells[column - 1] = text;
    };
    const endRow = (): void => {
        spend.cells(1 + cells.length);
        if (cells.length > 0) rows[row - 1] = cells;
        cells = [];
        column = 0;
    };

    for (const tag of tags(xml)) {
        if (tag.name === 'row') {
            endRow();
            if (!tag.closing) row = Number(attribute(tag, 'r')) || row + 1;
        } else if (tag.name === 'c' && !tag.closing) {
            spend.cells(1);
            column = columnNumber(attribute(tag, 'r') ?? '') || column + 1;
            type = attribute(tag, 't') ?? 'n';
            style = Number(attribute(tag, 's') ?? 0);
            inline = '';
        } else if (tag.name === 'v' && !tag.closing && type !== 'inlineStr') {
            put(shownText(textAt(xml, tag.end), type, style, workbook));
        } else if (tag.name === 'rPh') {
            isPhonetic = !tag.closing && !tag.empty;
        } else if (tag.name === 't' && !tag.closing && !tag.empty && !isPhonetic) {
            inline += textAt(xml, tag.end);
        } else if (tag.name === 'is' && tag.closing && type === 'inlineStr') {
            put(readEscapes(inline));
        } else if (tag.name === 'sheetData' && tag.closing) {
            break;
        }
    }
    endRow();
    spend.cells(rows.length);
    // Filled in: an empty row keeps its line, an empty cell its column.
    return Array.from(rows, (cells) => Array.from(cells ?? [], (cell) => cell ?? ''));
}

/** B12 → 2, and 0 for what names no column. */
function columnNumber(ref: string): number {
    const letters = /^[A-Z]{1,3}(?![A-Z])/i.exec(ref)?.[0] ?? '';
    return [...letters.toUpperCase()].reduce((n, letter) => n * 26 + letter.charCodeAt(0) - 64, 0);
}

/** What a cell shows, from what it holds. A formula no program ever calculated holds nothing. */
function shownText(value: string, type: string, style: number, {strings, formatOf}: Workbook): string {
    switch (type) {
        case 's':
            return strings[Number(value)] ?? '';
        case 'str':
            return readEscapes(value);
        case 'b':
            return value === '1' ? 'TRUE' : 'FALSE';
        case 'e':
        case 'd':
            // An error such as #N/A, or a date already written as ISO 8601.
            return value;
        default: {
            const n = Number(value);
            return value.trim() === '' || !Number.isFinite(n) ? value : formatOf(style)(n);
        }
    }
}

/** A string with its `_x000D_`-style escapes read. */
function readEscapes(text: string): string {
    return text.replace(/_x([\da-f]{4})_/gi, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)));
}
