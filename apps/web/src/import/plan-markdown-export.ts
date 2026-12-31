import { isSafeLink, markdownToDocument, parseCsv, planCsvTable } from '@notnote/editor';
import type {
  CsvColumn,
  CsvColumnType,
  CsvRow,
  CsvValue,
  EditorDocument,
  EditorMark,
  EditorNode,
} from '@notnote/editor';
import { NotNoteError } from '@notnote/shared';
import {
  attachmentBlockType,
  createAttachmentIndex,
  resolveAttachment,
} from './attachment-paths.js';
import type { AttachmentIndex } from './attachment-paths.js';
import { extractDocumentAttachments, isAttachmentPlaceholder } from './attachments.js';
import type { AttachmentLookup, PlannedAttachment } from './attachments.js';
const textEncoder = new TextEncoder();

/** UTF-8 size in bytes, without Node's Buffer, so the planner also runs in a browser. */
function utf8ByteLength(text: string): number {
  return textEncoder.encode(text).byteLength;
}

/** Deterministic 32-hex fallback key for files without a unique 32-hex Notion ID. */
function hashCanonical(value: unknown): string {
  const bytes = textEncoder.encode(JSON.stringify(value));
  const seeds = [0x811c9dc5, 0x9e3779b9, 0x85ebca6b, 0xc2b2ae35];
  let out = '';
  for (const seed of seeds) {
    let hash = (0x811c9dc5 ^ seed) >>> 0;
    for (const byte of bytes) {
      hash ^= byte;
      hash = Math.imul(hash, 0x01000193) >>> 0;
    }
    out += hash.toString(16).padStart(8, '0');
  }
  return out;
}

/**
 * A file of the export. A binary file has its size in bytes and, when its bytes were read (from a
 * ZIP), `data` so referenced attachments can be uploaded. Size-only entries cannot be uploaded.
 */
export type MarkdownExportFile =
  | { readonly path: string; readonly text: string }
  | { readonly path: string; readonly size: number; readonly data?: Uint8Array };

/** Both limits can only be lowered; a non-finite value falls back to the default. */
export interface MarkdownExportOptions {
  /** At most and by default 20,000. */
  readonly maxFiles?: number;
  /** The UTF-8 size of all texts together. At most and by default 200,000,000. */
  readonly maxTextBytes?: number;
}

export type MarkdownExportLossReason =
  /** The path is empty, absolute, or has `..`, `.`, a backslash or a control character. */
  | 'invalid_path'
  /** An earlier file has the same path. */
  | 'duplicate_path'
  /** The page or database of the folder `part` is missing, or cannot contain this object. */
  | 'not_in_its_parent'
  /** `part` says why the CSV file cannot be read. The pages of its rows become normal pages. */
  | 'database_not_read'
  /** No row of the CSV file fits, so the page has a new row with the values from its own lines. */
  | 'page_without_row'
  /** More than one row fits the page, so the order of the rows and of the paths decided. */
  | 'several_rows_fit'
  /** The value in the column `part` does not fit its type and is missing. */
  | 'value_left_out'
  /** See `CsvProblem`. */
  | 'apostrophe_removed'
  /** A value links to the page `part`, and only the title is left. */
  | 'relation_as_text'
  /** The link leads out of the export. Only its text is left. */
  | 'link_outside_export'
  /** The export has no such file. Only the text of the link is left. */
  | 'link_target_missing'
  /** The editor does not accept the address, as for `javascript:`. Only the text is left. */
  | 'link_not_allowed'
  /** The link leads to a place in a page and now leads to the whole page. */
  | 'link_to_block'
  /** `part` is the file that the page uses, or `null` if no page uses the file `path`. */
  | 'file_not_imported'
  /** Several binary entries have the linked base name, so the link stays text. */
  | 'attachment_ambiguous'
  /** The editor shows the block type `part` as text. */
  | 'no_editor_node'
  /** The mark `part` is lost. */
  | 'formatting';

export interface MarkdownExportLoss {
  /** The ID of the page, row or database, or `null` if the loss is about a file. */
  readonly id: string | null;
  readonly path: string;
  readonly kind: 'simplified' | 'left_out';
  readonly part: string | null;
  readonly reason: MarkdownExportLossReason;
}

export interface MarkdownExportContents {
  /** A link to another object of the plan has an address that `exportReferenceId` reads. */
  readonly document: EditorDocument;
  /** The IDs of all pages, rows and databases that the document links to, each once. */
  readonly references: readonly string[];
  /** ZIP attachments referenced by this body; placeholders carry their `uploadId` token. */
  readonly attachments: readonly PlannedAttachment[];
}

export interface MarkdownExportPage extends MarkdownExportContents {
  /** The 32 digits in the file name, or a hash if there are none or another file has them too. */
  readonly id: string;
  readonly title: string;
  /** The ID of a page or of a row, or `null` at the top level. */
  readonly parentId: string | null;
  readonly path: string;
}

export interface MarkdownExportRow {
  /** The ID of its page, or a hash if it has none. */
  readonly id: string;
  readonly title: string;
  /** The values by column name, as in `CsvTableRow`. */
  readonly values: Readonly<Record<string, CsvValue>>;
  /** `null` if the export has no page for the row. */
  readonly page: (MarkdownExportContents & { readonly path: string }) | null;
}

export interface MarkdownExportDatabase {
  readonly id: string;
  readonly title: string;
  readonly parentId: string | null;
  readonly path: string;
  /** The first column is the title. */
  readonly columns: readonly CsvColumn[];
  /** In the order of the CSV file, and then the pages without a row. */
  readonly rows: readonly MarkdownExportRow[];
}

export interface MarkdownExportAsset {
  readonly path: string;
  /** In bytes. */
  readonly size: number;
  /** The IDs of the pages and rows that use the file. */
  readonly usedBy: readonly string[];
}

export interface MarkdownExportPlan {
  readonly pages: readonly MarkdownExportPage[];
  readonly databases: readonly MarkdownExportDatabase[];
  /** The IDs of all pages, databases and rows, every parent before its children. */
  readonly order: readonly string[];
  /** All files that are neither a page nor a database. */
  readonly files: readonly MarkdownExportAsset[];
  readonly losses: readonly MarkdownExportLoss[];
}

interface Place {
  readonly path: string;
  /** Without a slash at the end, and empty at the top level. */
  readonly folder: string;
  /** The path without the extension, which is also the folder of the children. */
  readonly stem: string;
}

interface PageFile extends Place {
  readonly kind: 'page';
  readonly id: string;
  readonly title: string;
  /** The title as it is in the file, with all Markdown characters. */
  readonly rawTitle: string;
  readonly lines: readonly string[];
  /** A heading that is not the title and stays in the document. */
  readonly heading: string;
  /** The first line after the heading that is not blank. */
  readonly start: number;
  /** The first line of the document. */
  bodyStart: number;
  isRow: boolean;
  readonly properties: Map<number, Property | null>;
}

interface DatabaseFile extends Place {
  readonly kind: 'database';
  readonly id: string;
  readonly title: string;
  readonly header: CsvRow;
  readonly rows: Row[];
}

interface Asset {
  readonly path: string;
  readonly size: number;
  readonly bytes: Uint8Array | undefined;
  readonly usedBy: Set<string>;
}

type Target =
  | { readonly kind: 'object'; readonly id: string; readonly path: string }
  | { readonly kind: 'file'; readonly asset: Asset };

type Resolved = Target | { readonly kind: 'web' | 'outside' | 'missing' };

/** A file or page target, or a target of a relation that is missing or outside the export. */
type ValueTarget = Target | { readonly kind: 'missing' | 'outside'; readonly address: string };

/** A value without the addresses of files, and the targets that they had. */
interface CleanValue {
  readonly text: string;
  readonly targets: readonly ValueTarget[];
}

interface Property extends CleanValue {
  readonly column: number;
}

interface Row {
  readonly line: number;
  readonly title: string;
  readonly cells: readonly string[];
  /** The lines of each cell, as a page has them. */
  readonly cellLines: readonly (readonly string[])[];
  readonly filled: number;
  readonly targets: readonly ValueTarget[];
  page: PageFile | null;
  isAmbiguous: boolean;
}

interface Plan {
  readonly targets: Map<string, Target>;
  readonly resolved: Map<string, Map<string, Resolved>>;
  readonly usedIds: Set<string>;
  readonly losses: MarkdownExportLoss[];
  attachmentIndex: AttachmentIndex<Asset>;
}

const MAX_FILES = 20_000;
const MAX_TEXT_BYTES = 50_000_000;
/** The limit of `planCsvTable`, with the header. */
const MAX_CSV_ROWS = 50_000;
/**
 * Assumed rule for shortened Notion file names (the export format states no exact limit): Notion cuts
 * long names to at least about 40 UTF-8 bytes. A file name with fewer bytes is treated as complete,
 * and a heading may continue a file name only from 40 bytes on, so `Plan` never matches `Planning`.
 */
const MIN_SHORTENED_BYTES = 40;
const MAX_ADDRESS_LENGTH = 2_000;
const MAX_REPORTED_LENGTH = 100;
const REFERENCE_SCHEME = 'notnote-export:';
const UNTITLED = 'Untitled';
const ALL_ROWS = '_all';

const NOTION_ID = /(?:^| )([0-9a-f]{32})$/i;
const CONTROL_CHARACTER = /\p{Cc}/u;
const DRIVE = /^[a-z]:\//i;
const SCHEME = /^[a-z][a-z0-9+.-]*:/i;
const LINE_BREAK = /\r\n|\r|\n/;
const WHITESPACE = /\s/;
const NOT_IN_FILE_NAMES = /[<>:"\/\\|?*\p{Cc}]/gu;
const PAGE_IN_PARENTHESES = /\.(?:md|csv)\)$/i;
/** `planCsvTable` could read `January 5, 2026` as a list of two options. */
const LONG_DATE = /^\p{L}+ \d{1,2}, \d{4}/u;
const MARKS: ReadonlySet<string> = new Set(
  'bold italic strike underline color link code'.split(' '),
);

/**
 * Returns the ID in the address of a link that leads to another object of the plan, else `null`.
 *
 * The loader replaces these addresses when it knows the new objects. `isSafeLink` rejects them, so
 * one that was forgotten never becomes a link.
 */
export function exportReferenceId(href: string): string | null {
  return href.startsWith(REFERENCE_SCHEME) ? href.slice(REFERENCE_SCHEME.length) : null;
}

/**
 * Plans the pages and databases of a Notion export with the format "Markdown & CSV".
 *
 * Nothing disappears without an entry in `losses`. The plan does not depend on the order of `files`,
 * except that the first of two files with one path is used.
 *
 * Throws a `NotNoteError` only for too many files (`export_too_many_files`) and for too much text
 * (`export_too_large`).
 */
export function planMarkdownExport(
  files: readonly MarkdownExportFile[],
  options: MarkdownExportOptions = {},
): MarkdownExportPlan {
  checkLimits(files, options);
  const losses: MarkdownExportLoss[] = [];
  const plan: Plan = {
    targets: new Map(),
    resolved: new Map(),
    usedIds: new Set(),
    losses,
    attachmentIndex: createAttachmentIndex([]),
  };
  const { pages, databases, assets } = readFiles(files, plan);
  plan.attachmentIndex = createAttachmentIndex(assets);

  const owners = new Map<string, PageFile | DatabaseFile>();
  for (const object of [...databases, ...pages]) {
    owners.set(object.stem, object);
  }
  const pagesIn = new Map<string, PageFile[]>();
  for (const page of pages) {
    const siblings = pagesIn.get(page.folder);
    if (siblings === undefined) pagesIn.set(page.folder, [page]);
    else siblings.push(page);
  }
  for (const database of databases) {
    if (owners.get(database.stem) === database) {
      joinPages(plan, database, pagesIn.get(database.stem) ?? []);
    }
  }

  const findParent = ({ id, path, folder }: PageFile | DatabaseFile): string | null => {
    let place = folder;
    let owner = owners.get(place);
    // Row pages have pages in Notion's tree too, but here they cannot contain child pages.
    while (place !== '' && !(owner?.kind === 'page' && !owner.isRow)) {
      place = folderOf(place);
      owner = owners.get(place);
    }
    // A folder without an ID, as around a whole export, is not a page.
    if (place !== folder && (owners.has(folder) || NOTION_ID.test(nameOf(folder)))) {
      losses.push({ id, path, kind: 'simplified', part: folder, reason: 'not_in_its_parent' });
    }
    return place === '' ? null : (owner?.id ?? null);
  };

  const plannedPages: MarkdownExportPage[] = [];
  const plannedDatabases: MarkdownExportDatabase[] = [];
  const order: string[] = [];
  const objects = [...pages.filter(({ isRow }) => !isRow), ...databases];
  // What contains an object is in fewer folders, so it comes first.
  for (const object of objects.sort(compareDepth)) {
    const { id, title, path } = object;
    const parentId = findParent(object);
    order.push(id);
    if (object.kind === 'page') {
      plannedPages.push({ id, title, parentId, path, ...readContents(plan, object) });
      continue;
    }
    const { columns, rows } = planRows(plan, object);
    plannedDatabases.push({ id, title, parentId, path, columns, rows });
    for (const row of rows) order.push(row.id);
  }

  for (const { path, usedBy } of assets) {
    if (usedBy.size === 0) {
      losses.push({ id: null, path, kind: 'left_out', part: null, reason: 'file_not_imported' });
    }
  }
  return {
    pages: plannedPages,
    databases: plannedDatabases,
    order,
    files: assets.map((asset) => ({ ...asset, usedBy: [...asset.usedBy] })),
    losses,
  };
}

/** A hash ID that no page, database or row of the plan uses yet, recorded in `usedIds`. */
function unusedHash(
  seed: { readonly path: string } | { readonly database: string; readonly line: number },
  usedIds: Set<string>,
): string {
  for (let attempt = 0; ; attempt += 1) {
    const id = hashCanonical(attempt === 0 ? seed : { ...seed, attempt });
    if (usedIds.has(id)) continue;
    usedIds.add(id);
    return id;
  }
}

function checkLimits(files: readonly MarkdownExportFile[], options: MarkdownExportOptions): void {
  const maxFiles = finiteLimit(options.maxFiles, MAX_FILES);
  const maxBytes = finiteLimit(options.maxTextBytes, MAX_TEXT_BYTES);
  if (files.length > maxFiles) {
    throw new NotNoteError(
      'export_too_many_files',
      `The export has ${files.length} files, and at most ${maxFiles} can be imported at once`,
    );
  }
  let bytes = 0;
  for (const file of files) {
    bytes += 'text' in file ? utf8ByteLength(file.text) : 0;
  }
  if (bytes > maxBytes) {
    throw new NotNoteError(
      'export_too_large',
      `The export has ${bytes} bytes of text, and at most ${maxBytes} can be imported at once`,
    );
  }
}

function finiteLimit(value: number | undefined, max: number): number {
  return value === undefined || !Number.isFinite(value) ? max : Math.min(value, max);
}

const folderOf = (path: string): string => path.slice(0, Math.max(0, path.lastIndexOf('/')));
const nameOf = (path: string): string => path.slice(path.lastIndexOf('/') + 1);

function compareTexts(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function compareDepth(left: Place, right: Place): number {
  const depth = left.path.split('/').length - right.path.split('/').length;
  return depth || compareTexts(left.path, right.path);
}

/** Whether a path or an address starts at a root or has characters that a path cannot have. */
function isOutside(path: string): boolean {
  return (
    path.startsWith('/') || DRIVE.test(path) || path.includes('\\') || CONTROL_CHARACTER.test(path)
  );
}

function isValidPath(path: string): boolean {
  return !isOutside(path) && path.split('/').every((part) => !['', '.', '..'].includes(part));
}

function readFiles(
  files: readonly MarkdownExportFile[],
  plan: Plan,
): {
  readonly pages: readonly PageFile[];
  readonly databases: readonly DatabaseFile[];
  readonly assets: readonly Asset[];
} {
  const { targets, losses, usedIds } = plan;
  const byPath = new Map<string, MarkdownExportFile>();
  for (const file of files) {
    // macOS writes the names in ZIP files in another form than the links have.
    const path = file.path.normalize('NFC');
    const reason = !isValidPath(path) ? 'invalid_path' : byPath.has(path) ? 'duplicate_path' : null;
    if (reason === null) byPath.set(path, file);
    else losses.push({ id: null, path: file.path, kind: 'left_out', part: null, reason });
  }

  const idOf = (path: string, stem: string): string => {
    const found = NOTION_ID.exec(nameOf(stem))?.[1]?.toLowerCase();
    if (found !== undefined && !usedIds.has(found)) {
      usedIds.add(found);
      return found;
    }
    return unusedHash({ path }, usedIds);
  };

  const pages: PageFile[] = [];
  const assets: Asset[] = [];
  const tables = new Map<string, { path: string; text: string }[]>();
  for (const [path, file] of [...byPath].sort(([left], [right]) => compareTexts(left, right))) {
    const extension = /[^/](\.(?:md|csv))$/i.exec(path)?.[1]?.toLowerCase();
    if (!('text' in file) || extension === undefined) {
      const size = 'text' in file ? utf8ByteLength(file.text) : file.size;
      const bytes = 'data' in file ? file.data : undefined;
      const asset = { path, size, bytes, usedBy: new Set<string>() };
      assets.push(asset);
      targets.set(path, { kind: 'file', asset });
      continue;
    }
    const stem = path.slice(0, -extension.length);
    if (extension === '.md') {
      const id = idOf(path, stem);
      pages.push(readPage({ path, folder: folderOf(path), stem }, id, file.text));
      targets.set(path, { kind: 'object', id, path });
      continue;
    }
    const short = stem.endsWith(ALL_ROWS) ? stem.slice(0, -ALL_ROWS.length) : stem;
    const hasAllRows =
      short !== stem &&
      nameOf(short) !== '' &&
      (NOTION_ID.test(short) || byPath.has(`${short}.csv`));
    const key = hasAllRows ? short : stem;
    const variants = tables.get(key) ?? [];
    if (hasAllRows) variants.unshift({ path, text: file.text });
    else variants.push({ path, text: file.text });
    tables.set(key, variants);
  }

  const readable = [...tables].flatMap(([stem, variants]) => {
    const table = readTable(variants, losses);
    if (table === null) return [];
    const id = idOf(`${stem}.csv`, stem);
    for (const { path } of variants) targets.set(path, { kind: 'object', id, path: table.path });
    return [{ ...table, id, stem }];
  });
  // Only now every address in a cell can be found.
  const databases = readable.map(({ id, stem, path, header, body }): DatabaseFile => {
    const place = { path, folder: folderOf(path), stem };
    const rows = body.map((row) => readRow(plan, path, row));
    return { kind: 'database', ...place, id, title: fileTitle(stem), header, rows };
  });
  return { pages, databases, assets };
}

/** Returns the first file that can be read. */
function readTable(
  variants: readonly { readonly path: string; readonly text: string }[],
  losses: MarkdownExportLoss[],
): { readonly path: string; readonly header: CsvRow; readonly body: readonly CsvRow[] } | null {
  for (const { path, text } of variants) {
    let part = 'The file is empty';
    try {
      const rows = parseCsv(text, { separator: ',' });
      // `planCsvTable` also leaves out blank lines, unless the table has only one column.
      const isWide = rows.some(({ cells }) => cells.length > 1);
      const isUsed = ({ cells }: CsvRow): boolean => cells.length > 1 || cells[0] !== '';
      const [header, ...body] = isWide ? rows.filter(isUsed) : rows;
      if (header !== undefined) return { path, header, body };
    } catch (error) {
      if (!(error instanceof NotNoteError)) throw error;
      part = error.message;
    }
    losses.push({ id: null, path, kind: 'left_out', part, reason: 'database_not_read' });
  }
  return null;
}

function fileTitle(stem: string): string {
  return nameOf(stem).replace(NOTION_ID, '').trim();
}

/** Keeps whitespace and safe punctuation: only characters outside file names become a space. */
const comparableTitle = (title: string): string =>
  title.normalize('NFKD').replace(NOT_IN_FILE_NAMES, ' ').replaceAll(/\s+/g, ' ').trim();

function isTitleOf(heading: string, name: string): boolean {
  const [full, short] = [comparableTitle(heading), comparableTitle(name)];
  const canBeShort = short !== '' && utf8ByteLength(name) >= MIN_SHORTENED_BYTES;
  return full === short || (canBeShort && full.startsWith(short));
}

function readPage(place: Place, id: string, text: string): PageFile {
  const lines = text.replace(/^\uFEFF/, '').split(LINE_BREAK);
  const skipBlank = (from: number): number => {
    let index = from;
    while (index < lines.length && lines[index]?.trim() === '') index += 1;
    return index;
  };
  let start = skipBlank(0);
  let title = fileTitle(place.stem);
  let rawTitle = title;
  let heading = '';
  const first = lines[start] ?? '';
  const { document } = markdownToDocument(first);
  const node = document.content[0];
  if (node?.type === 'heading') {
    const found = textOf(node).trim();
    const hasContent = node.content !== undefined && node.content.length > 0;
    // A heading with a link or a non-text node holds more than the title, so it stays in the document.
    const isPlainText =
      rejectedAddresses(first, document).length === 0 &&
      (node.content ?? []).every(
        (child) =>
          child.type === 'text' && !(child.marks ?? []).some((mark) => mark.type === 'link'),
      );
    if (found !== '' && isPlainText && isTitleOf(found, title)) {
      title = found;
      rawTitle = first.trimStart().replace(/^#+/, '').trim();
    } else if (hasContent) {
      heading = `${first}\n\n`;
    }
    start = skipBlank(start + 1);
  }
  const properties = new Map<number, Property | null>();
  const contents = { lines, heading, start, bodyStart: start, isRow: false, properties };
  return { kind: 'page', ...place, id, title, rawTitle, ...contents };
}

function textOf(node: EditorNode): string {
  if (node.type === 'hardBreak') return ' ';
  return (node.text ?? '') + (node.content ?? []).map(textOf).join('');
}

/** Finds what an address in the file `from` leads to, remembering answers for the same folder. */
function resolve(plan: Plan, href: string, from: string): Resolved {
  // Empty or a fragment or query alone: the file itself.
  if (href === '' || href.charCodeAt(0) === 35 || href.charCodeAt(0) === 63) {
    return plan.targets.get(from) ?? { kind: 'missing' };
  }
  const folder = folderOf(from);
  const byHref = plan.resolved.get(folder);
  const cached = byHref?.get(href);
  if (cached !== undefined) return cached;

  const found = resolveFull(plan.targets, href, folder);
  if (byHref === undefined) plan.resolved.set(folder, new Map([[href, found]]));
  else byHref.set(href, found);
  return found;
}

function resolveFull(targets: Map<string, Target>, href: string, folder: string): Resolved {
  if (SCHEME.test(href)) return { kind: 'web' };
  const hashAt = href.indexOf('#');
  const queryAt = href.indexOf('?');
  let end = href.length;
  if (hashAt >= 0) end = hashAt;
  if (queryAt >= 0 && queryAt < end) end = queryAt;
  const address = end === href.length ? href : href.slice(0, end);
  let path = address;
  if (address.includes('%')) {
    try {
      path = decodeURIComponent(address);
    } catch {
      // A `%` that encodes nothing is a normal character of the name.
    }
  }
  if (path === '') return { kind: 'missing' };
  return resolvePath(targets, path, folder);
}

function resolvePath(targets: Map<string, Target>, path: string, folder: string): Resolved {
  // Most links are of this kind. Only valid paths are in `targets`, so nothing else is found here.
  const direct = targets.get(folder === '' ? path : `${folder}/${path}`);
  if (direct !== undefined) return direct;
  if (isOutside(path)) return { kind: 'outside' };
  const parts = folder === '' ? [] : folder.split('/');
  for (const part of path.normalize('NFC').split('/')) {
    if (part === '..' && parts.pop() === undefined) return { kind: 'outside' };
    if (part !== '' && part !== '.' && part !== '..') parts.push(part);
  }
  return targets.get(parts.join('/')) ?? { kind: 'missing' };
}

/** Values name other files as `photo.png` or `Title (page.md)`, seen from the file they are in. */
function cleanValue(plan: Plan, value: string, from: string): CleanValue {
  if (!value.includes('.')) return { text: value, targets: [] };
  const targets: ValueTarget[] = [];
  const clean = (part: string): string => {
    if (part === '' || part.length > MAX_ADDRESS_LENGTH) return part;
    const file = resolve(plan, part, from);
    if (file.kind === 'file') {
      targets.push(file);
      return nameOf(file.asset.path);
    }
    if (!PAGE_IN_PARENTHESES.test(part)) return part;
    let failure: Extract<ValueTarget, { kind: 'missing' | 'outside' }> | undefined;
    for (let open = part.indexOf(' ('); open >= 0; open = part.indexOf(' (', open + 1)) {
      const address = part.slice(open + 2, -1);
      const page = resolve(plan, address, from);
      if (page.kind === 'object') {
        targets.push(page);
        return part.slice(0, open);
      }
      if (page.kind === 'missing' || page.kind === 'outside')
        failure = { kind: page.kind, address };
    }
    if (failure !== undefined) targets.push(failure);
    return part;
  };

  // A file name or relation title can hold `, `: try the whole value before splitting multi-values.
  if (value.length <= MAX_ADDRESS_LENGTH) {
    const file = resolve(plan, value, from);
    if (file.kind === 'file') {
      targets.push(file);
      return { text: nameOf(file.asset.path), targets };
    }
    const open = value.lastIndexOf(' (');
    if (PAGE_IN_PARENTHESES.test(value) && value.indexOf(')') === value.length - 1 && open >= 0) {
      const address = value.slice(open + 2, -1);
      const page = resolve(plan, address, from);
      if (page.kind === 'object') {
        targets.push(page);
        return { text: value.slice(0, open), targets };
      }
      if (page.kind === 'missing' || page.kind === 'outside') {
        targets.push({ kind: page.kind, address });
        return { text: value, targets };
      }
    }
  }
  return { text: value.split(', ').map(clean).join(', '), targets };
}

function readRow(plan: Plan, from: string, { line, cells: source }: CsvRow): Row {
  const [title = '', ...others] = source;
  const values = others.map((cell) => cleanValue(plan, cell, from));
  const cells = [title, ...values.map(({ text }) => text)];
  const cellLines = cells.map((cell) =>
    cell
      .trim()
      .split(LINE_BREAK)
      .map((text) => text.trim()),
  );
  return {
    line,
    title,
    cells,
    cellLines,
    filled: cells.slice(1).filter((cell) => cell.trim() !== '').length,
    targets: values.flatMap(({ targets }) => targets),
    page: null,
    isAmbiguous: false,
  };
}

const rowKey = (title: string): string =>
  title.normalize('NFC').replaceAll(/\s+/g, ' ').trim() || UNTITLED;

/** Gives every page in the folder of the database a row. */
function joinPages(plan: Plan, database: DatabaseFile, pages: readonly PageFile[]): void {
  const { header, rows } = database;
  const columns = new Map<string, number>();
  for (const [index, name] of header.cells.entries()) {
    const key = name.normalize('NFC').trim();
    if (index > 0 && key !== '' && !columns.has(key)) columns.set(key, index);
  }
  const rowsOf = new Map<string, Row[]>();
  for (const row of rows) {
    const key = rowKey(row.title);
    const others = rowsOf.get(key);
    if (others === undefined) rowsOf.set(key, [row]);
    else others.push(row);
  }

  // A page that has all values of a row goes first, so that no other page takes its row.
  for (const needsAll of [true, false]) {
    for (const page of pages) {
      if (page.isRow) continue;
      const candidates = rowsOf.get(rowKey(page.title)) ?? rowsOf.get(rowKey(page.rawTitle)) ?? [];
      const first = propertyAt(plan, page, page.start, columns);
      const row = findRow(candidates, (candidate) => {
        if (candidate.page !== null) return false;
        // The first value alone rules out most rows, which counts if thousands have one title.
        if (first !== null && first.text !== (candidate.cellLines[first.column]?.[0] ?? '')) {
          return false;
        }
        const match = matchProperties(plan, page, candidate, columns);
        return match !== null && (!needsAll || match.filled === candidate.filled);
      });
      if (row === undefined) continue;
      row.page = page;
      page.isRow = true;
      page.bodyStart = matchProperties(plan, page, row, columns)?.end ?? page.start;
      if (row.isAmbiguous) report(plan, page, 'simplified', 'several_rows_fit');
    }
  }

  let line = rows.at(-1)?.line ?? header.line;
  for (const page of pages) {
    // Without space for more rows, the page becomes a normal page.
    if (page.isRow || rows.length + 1 >= MAX_CSV_ROWS) continue;
    const cells = header.cells.map(() => '');
    cells[0] = page.title;
    const targets: ValueTarget[] = [];
    const seen = new Set<number>();
    let index = page.start;
    for (;;) {
      const property = propertyAt(plan, page, index, columns);
      if (property === null || seen.has(property.column)) break;
      seen.add(property.column);
      cells[property.column] = property.text;
      for (const target of property.targets) targets.push(target);
      index += 1;
    }
    line += 1;
    const { title } = page;
    const matching = { cellLines: [], filled: 0, isAmbiguous: false };
    rows.push({ line, title, cells, targets, page, ...matching });
    page.isRow = true;
    page.bodyStart = index;
    report(plan, page, 'simplified', 'page_without_row');
  }
}

/** Returns the first row that fits, and marks it and the next one if there are several. */
function findRow(rows: readonly Row[], fits: (row: Row) => boolean): Row | undefined {
  let found: Row | undefined;
  for (const row of rows) {
    if (!fits(row)) continue;
    if (found !== undefined) {
      for (const match of [found, row]) match.isAmbiguous = true;
      return found;
    }
    found = row;
  }
  return found;
}

/** Reads the line `Name: value` if the database has a column with this name. */
function propertyAt(
  plan: Plan,
  page: PageFile,
  index: number,
  columns: ReadonlyMap<string, number>,
): Property | null {
  const known = page.properties.get(index);
  if (known !== undefined) return known;
  const line = page.lines[index] ?? '';
  let property: Property | null = null;
  // A name can have a colon too, so the longest name counts.
  let colon = line.indexOf(':');
  for (; colon >= 0 && colon <= MAX_ADDRESS_LENGTH; colon = line.indexOf(':', colon + 1)) {
    const column = columns.get(line.slice(0, colon).normalize('NFC').trim());
    const value = line.slice(colon + 1);
    if (column !== undefined && (value === '' || value.startsWith(' '))) {
      property = { column, ...cleanValue(plan, value.trim(), page.path) };
    }
  }
  page.properties.set(index, property);
  return property;
}

/**
 * Compares the property lines of a page with a row. Returns `null` if a value is different, else the
 * line after them and how many of the values are not empty.
 */
function matchProperties(
  plan: Plan,
  page: PageFile,
  row: Row,
  columns: ReadonlyMap<string, number>,
): { readonly end: number; readonly filled: number } | null {
  const seen = new Set<number>();
  let end = page.start;
  let filled = 0;
  for (;;) {
    const property = propertyAt(plan, page, end, columns);
    if (property === null || seen.has(property.column)) return { end, filled };
    const [first, ...others] = row.cellLines[property.column] ?? [''];
    if (property.text !== first) return null;
    for (const [index, text] of others.entries()) {
      if (page.lines[end + index + 1]?.trim() !== text) return null;
    }
    seen.add(property.column);
    filled += first === '' ? 0 : 1;
    end += others.length + 1;
  }
}

function planRows(
  plan: Plan,
  { id, path, header, rows }: DatabaseFile,
): Pick<MarkdownExportDatabase, 'columns' | 'rows'> {
  const types = new Map<string, CsvColumnType>();
  for (const [index, { name }] of planCsvTable([header]).columns.entries()) {
    if (index === 0) types.set(name, 'title');
    else if (rows.some(({ cells }) => LONG_DATE.test(cells[index] ?? ''))) types.set(name, 'text');
  }
  const table = planCsvTable([header, ...rows], { types });
  const valuesOf = new Map(table.rows.map(({ line, values }) => [line, values]));
  const ownerOf = new Map<number, Pick<PageFile, 'id' | 'path'>>();
  const planned = rows.map(({ line, title, targets, page }): MarkdownExportRow => {
    const owner = page ?? { id: unusedHash({ database: id, line }, plan.usedIds), path };
    ownerOf.set(line, owner);
    const seenTargets = new Set<string>();
    for (const target of targets) {
      const key =
        target.kind === 'file'
          ? `file ${target.asset.path}`
          : target.kind === 'object'
            ? `object ${target.path}`
            : `${target.kind} ${target.address}`;
      if (seenTargets.has(key)) continue;
      seenTargets.add(key);
      if (target.kind === 'file') useFile(plan, owner, target.asset);
      else if (target.kind === 'object')
        report(plan, owner, 'simplified', 'relation_as_text', target.path);
      else {
        report(
          plan,
          owner,
          'left_out',
          target.kind === 'outside' ? 'link_outside_export' : 'link_target_missing',
          target.address,
        );
      }
    }
    return {
      id: owner.id,
      title,
      values: valuesOf.get(line) ?? {},
      page: page && { path: page.path, ...readContents(plan, page) },
    };
  });
  for (const { kind, line, column } of table.problems) {
    const owner = ownerOf.get(line) ?? { id, path };
    if (kind === 'left_out') report(plan, owner, kind, 'value_left_out', column);
    else report(plan, owner, 'simplified', kind, column);
  }
  return { columns: table.columns, rows: planned };
}

function report(
  { losses }: Plan,
  { id, path }: Pick<PageFile, 'id' | 'path'>,
  kind: MarkdownExportLoss['kind'],
  reason: MarkdownExportLossReason,
  part: string | null = null,
): void {
  losses.push({ id, path, kind, part, reason });
}

/** A page has one loss for each file, even if it shows the file more than once. */
function useFile(plan: Plan, owner: Pick<PageFile, 'id' | 'path'>, asset: Asset): void {
  if (asset.usedBy.has(owner.id)) return;
  asset.usedBy.add(owner.id);
  report(plan, owner, 'left_out', 'file_not_imported', asset.path);
}

function readContents(plan: Plan, page: PageFile): MarkdownExportContents {
  const source = page.heading + page.lines.slice(page.bodyStart).join('\n');
  const pre = preRewriteLinks(plan, page.path, source);
  const parsed = markdownToDocument(pre === null ? source : pre.text);
  if (pre !== null && matchesSentinels(parsed.document.content, pre.links)) {
    return buildContents(plan, page, source, parsed, pre);
  }
  if (pre === null) return buildContents(plan, page, source, parsed, null);
  return buildContents(plan, page, source, markdownToDocument(source), null);
}

function buildContents(
  plan: Plan,
  page: PageFile,
  source: string,
  { document, unsupported }: { document: EditorDocument; unsupported: ReadonlyMap<string, number> },
  pre: LocalRewrite | null,
): MarkdownExportContents {
  for (const type of unsupported.keys()) {
    report(plan, page, 'simplified', MARKS.has(type) ? 'formatting' : 'no_editor_node', type);
  }
  for (const address of rejectedAddresses(source, document)) {
    report(plan, page, 'left_out', 'link_not_allowed', address);
  }

  const references = new Set<string>();
  const reported = new Set<string>();
  const linkMarks = new Map<string, EditorMark>();
  const linkMarkFor = (href: string): EditorMark => {
    let mark = linkMarks.get(href);
    if (mark === undefined) {
      mark = linkTo(href);
      linkMarks.set(href, mark);
    }
    return mark;
  };
  const lose = (reason: MarkdownExportLossReason, href: string): void => {
    if (reported.has(`${reason} ${href}`)) return;
    reported.add(`${reason} ${href}`);
    report(plan, page, reason === 'link_to_block' ? 'simplified' : 'left_out', reason, href);
  };

  const extracted = extractDocumentAttachments(
    document.content,
    (href): AttachmentLookup => {
      const found = resolveAttachment(plan.attachmentIndex, href, page.path);
      if (found.kind === 'ready') {
        const { asset } = found;
        asset.usedBy.add(page.id);
        const { bytes } = asset;
        return {
          kind: 'ready',
          target: {
            path: asset.path,
            name: nameOf(asset.path),
            blockType: bytes === undefined ? 'file' : attachmentBlockType(bytes),
          },
        };
      }
      if (found.kind === 'ambiguous') {
        for (const candidate of found.candidates) {
          const target = plan.targets.get(candidate);
          if (target?.kind === 'file') target.asset.usedBy.add(page.id);
        }
        return { kind: 'ambiguous' };
      }
      return { kind: 'other' };
    },
    (href) => lose('attachment_ambiguous', href),
  );
  /** Returns the new address, or `null` if only a text can stay. */
  const replace = (href: string): string | null => {
    const target = resolve(plan, href, page.path);
    switch (target.kind) {
      case 'web':
        return href;
      case 'object':
        if (href.includes('#')) lose('link_to_block', href);
        references.add(target.id);
        return REFERENCE_SCHEME + target.id;
      case 'file':
        useFile(plan, page, target.asset);
        return null;
      default:
        lose(target.kind === 'outside' ? 'link_outside_export' : 'link_target_missing', href);
        return null;
    }
  };

  const rewrite = (node: EditorNode): EditorNode => {
    if (isAttachmentPlaceholder(node)) return node;
    if (node.type === 'image') {
      const { src, alt } = node.attrs ?? {};
      const address = typeof src === 'string' ? src : '';
      const href = replace(address);
      if (href === address) return node;
      const text = typeof alt === 'string' && alt !== address ? alt : readableName(address);
      const marks = href === null ? {} : { marks: [linkMarkFor(href)] };
      return { type: 'paragraph', content: [{ type: 'text', text, ...marks }] };
    }
    const address = linkHrefOf(node);
    if (address === undefined) return node;
    const href = replace(address);
    if (href === address) return node;
    const others = (node.marks ?? []).filter(({ type }) => type !== 'link');
    const marks = href === null ? others : [linkMarkFor(href), ...others];
    // An image without a description has its address as the text.
    const text = node.text === address ? readableName(address) : node.text;
    return {
      type: node.type,
      ...(text === undefined ? {} : { text }),
      ...(marks.length === 0 ? {} : { marks }),
    };
  };
  // The document is new and nobody else has it, so it can change in place, which is much faster.
  const rewriteAll = (nodes: EditorNode[]): void => {
    let isChanged = false;
    for (const [index, node] of nodes.entries()) {
      if (node.content !== undefined) {
        rewriteAll(node.content);
        continue;
      }
      const changed = rewrite(node);
      isChanged ||= changed !== node;
      nodes[index] = changed;
    }
    if (isChanged) joinTexts(nodes);
  };

  if (pre === null) {
    rewriteAll(extracted.content);
    return {
      document: { ...document, content: extracted.content },
      references: [...references],
      attachments: extracted.attachments,
    };
  }

  let cursor = 0;
  const expand = (nodes: EditorNode[]): EditorNode[] => {
    const pieces: EditorNode[] = [];
    for (const node of nodes) {
      if (node.content !== undefined) {
        pieces.push({ ...node, content: expand(node.content) });
        continue;
      }
      const text = node.text;
      if (node.type !== 'text' || text === undefined || !text.includes(SENTINEL_OPEN)) {
        pieces.push(rewrite(node));
        continue;
      }
      let from = 0;
      while (from < text.length) {
        const open = text.indexOf(SENTINEL_OPEN, from);
        if (open < 0) break;
        const close = text.indexOf(SENTINEL_CLOSE, open + 1);
        const item = pre.links[cursor];
        if (close < 0 || item === undefined) break;
        cursor += 1;
        if (open > from) pieces.push({ ...node, text: text.slice(from, open) });
        references.add(item.id);
        if (item.href.includes('#')) lose('link_to_block', item.href);
        pieces.push({
          type: 'text',
          text: item.label,
          marks: [linkMarkFor(item.reference), ...(node.marks ?? [])],
        });
        from = close + 1;
      }
      if (from < text.length) pieces.push({ ...node, text: text.slice(from) });
    }
    joinTexts(pieces);
    return pieces;
  };
  const content = expand(extracted.content);
  return {
    document: { ...document, content },
    references: [...references],
    attachments: extracted.attachments,
  };
}

const linkTo = (href: string): EditorMark => ({ type: 'link', attrs: { href } });

function linkHrefOf(node: EditorNode): string | undefined {
  for (const mark of node.marks ?? []) {
    if (mark.type !== 'link') continue;
    const href = mark.attrs?.['href'];
    return typeof href === 'string' ? href : undefined;
  }
  return undefined;
}

/** The last part of an address, for a text. It is never empty. */
function readableName(address: string): string {
  const name = nameOf(address);
  try {
    return nameOf(decodeURIComponent(name)) || address;
  } catch {
    return name || address;
  }
}

/** Neighbors with the same format become one text, as in every document of the editor. */
function joinTexts(nodes: EditorNode[]): void {
  let length = 0;
  for (const node of nodes) {
    const last = nodes[length - 1];
    if (node.text !== undefined && last?.text !== undefined && hasSameMarks(last, node)) {
      nodes[length - 1] = { ...last, text: last.text + node.text };
    } else {
      nodes[length] = node;
      length += 1;
    }
  }
  nodes.length = length;
}

function hasSameMarks({ marks: left }: EditorNode, { marks: right }: EditorNode): boolean {
  if (left === undefined || right === undefined) return left === right;
  if (left.length !== right.length) return false;
  for (const [index, mark] of left.entries()) {
    const other = right[index];
    if (other === undefined || !sameMark(mark, other)) return false;
  }
  return true;
}

function sameMark(left: EditorMark, right: EditorMark): boolean {
  if (left === right) return true;
  if (left.type !== right.type) return false;
  const a = left.attrs;
  const b = right.attrs;
  if (a === b) return true;
  if (a === undefined || b === undefined) return false;
  const keys = Object.keys(a);
  if (keys.length !== Object.keys(b).length) return false;
  return keys.every((key) => a[key] === b[key]);
}

/**
 * Sources on which `preRewriteLinks` never touches a link. Anything that could put brackets in code,
 * raw HTML (`<`) or change how a label is read stays on the direct `markdownToDocument` path.
 */
const PRE_FORBIDDEN = ['`', '~', '$$', '|', '\\', '«', '»', '<'];
const RICH_LABEL = /[\[\]\\*_~&<|`\r\n]/;
const SENTINEL_OPEN = '«';
const SENTINEL_CLOSE = '»';

interface PreLink {
  readonly id: string;
  readonly label: string;
  readonly href: string;
  readonly reference: string;
}

interface LocalRewrite {
  readonly text: string;
  readonly links: readonly PreLink[];
}

/**
 * Replaces plain top-level links to pages and databases of the export by sentinel text, so
 * `markdownToDocument` reads them as fast plain text instead of Markdown links.
 *
 * Follows the bracket stack and `inactiveBrackets` of the editor's inline reader on every line, and
 * only when that stack is empty at the end of every line. Returns `null` (use the direct path) for
 * anything else.
 */
function preRewriteLinks(plan: Plan, from: string, source: string): LocalRewrite | null {
  for (const token of PRE_FORBIDDEN) {
    if (source.includes(token)) return null;
  }
  if (!source.includes('[')) return { text: source, links: [] };

  const lines = source.split('\n');
  const out: string[] = [];
  const links: PreLink[] = [];

  for (const line of lines) {
    const firstCode = line.charCodeAt(0);
    if (firstCode === 32 || firstCode === 9) {
      let at = 0;
      let column = 0;
      while (at < line.length && (line.charAt(at) === ' ' || line.charAt(at) === '\t')) {
        column += line.charAt(at) === '\t' ? 4 - (column % 4) : 1;
        at += 1;
      }
      if (at === line.length) {
        out.push(line);
        continue;
      }
      // Indented code never reaches the inline reader; let the direct path read this page.
      if (column >= 4) return null;
    }
    if (firstCode === undefined || !line.includes('[')) {
      out.push(line);
      continue;
    }

    const brackets: { readonly start: number; readonly image: boolean }[] = [];
    let inactive = 0;
    const parts: string[] = [];
    let written = 0;
    let pos = 0;

    while (pos < line.length) {
      const openAt = line.indexOf('[', pos);
      const closeAt = line.indexOf(']', pos);
      if (openAt < 0 && closeAt < 0) break;
      if (openAt >= 0 && (closeAt < 0 || openAt < closeAt)) {
        brackets.push({ start: openAt, image: line.charAt(openAt - 1) === '!' });
        pos = openAt + 1;
        continue;
      }

      pos = closeAt;
      const bracket = brackets.pop();
      const depth = brackets.length;
      const wasInactive = inactive;
      const isActive = bracket !== undefined && (bracket.image || depth >= wasInactive);
      if (isActive && line.charAt(pos + 1) === '(') {
        const target = simpleTarget(line, pos + 2);
        if (target === null) return null;
        if (bracket !== undefined && !bracket.image && depth === 0) {
          const label = line.slice(bracket.start + 1, pos);
          if (
            label.length > 0 &&
            label.trim() === label &&
            !RICH_LABEL.test(label) &&
            target.href !== '' &&
            !target.href.includes('&')
          ) {
            const resolved = resolve(plan, target.href, from);
            if (resolved.kind === 'object') {
              parts.push(line.slice(written, bracket.start), SENTINEL_OPEN, label, SENTINEL_CLOSE);
              written = target.end;
              links.push({
                id: resolved.id,
                label,
                href: target.href,
                reference: REFERENCE_SCHEME + resolved.id,
              });
              pos = target.end;
              continue;
            }
          }
        }
        inactive = bracket !== undefined && !bracket.image ? depth : Math.min(wasInactive, depth);
        pos = target.end;
        continue;
      }
      inactive = Math.min(wasInactive, depth);
      pos += 1;
    }

    if (brackets.length !== 0) return null;
    if (written === 0) out.push(line);
    else {
      parts.push(line.slice(written));
      out.push(parts.join(''));
    }
  }
  return { text: out.join('\n'), links };
}

/** `(address)` right after `](`, without a title, escapes, spaces or inner parentheses. */
function simpleTarget(line: string, start: number): { href: string; end: number } | null {
  let pos = start;
  while (line.charAt(pos) === ' ' || line.charAt(pos) === '\t') pos += 1;
  const urlStart = pos;
  for (; pos < line.length; pos += 1) {
    const code = line.charCodeAt(pos);
    const char = line.charAt(pos);
    if (char === ')') return { href: line.slice(urlStart, pos), end: pos + 1 };
    if (code <= 32 || code === 127 || char === '(' || char === '<' || char === '\\') return null;
  }
  return null;
}

/** Whether the sentinel links appear exactly where and with the label that was put in, as text. */
function matchesSentinels(nodes: readonly EditorNode[], links: readonly PreLink[]): boolean {
  let next = 0;
  const visit = (list: readonly EditorNode[]): boolean => {
    for (const node of list) {
      if (node.type === 'codeBlock') {
        if ((node.content ?? []).some((child) => child.text?.includes(SENTINEL_OPEN))) return false;
        continue;
      }
      if (node.content !== undefined && !visit(node.content)) return false;
      const text = node.text;
      if (text === undefined || !text.includes(SENTINEL_OPEN)) continue;
      if (node.type !== 'text' || node.marks?.some(({ type }) => type === 'code')) return false;
      let from = 0;
      for (;;) {
        const open = text.indexOf(SENTINEL_OPEN, from);
        if (open < 0) break;
        const close = text.indexOf(SENTINEL_CLOSE, open + 1);
        const link = links[next];
        if (close < 0 || link === undefined || text.slice(open + 1, close) !== link.label) {
          return false;
        }
        next += 1;
        from = close + 1;
      }
    }
    return true;
  };
  return visit(nodes) && next === links.length;
}

/**
 * Finds the addresses that `markdownToDocument` leaves out without a word. An address that is still
 * in the text, as in code, was not a link.
 */
function rejectedAddresses(source: string, document: EditorDocument): readonly string[] {
  const found = new Set<string>();
  for (let at = source.indexOf(']('); at >= 0; at = source.indexOf('](', at + 2)) {
    let from = at + 2;
    while (from < source.length && WHITESPACE.test(source.charAt(from))) from += 1;
    const start = source.charAt(from) === '<' ? from + 1 : from;
    const [address = ''] = source.slice(start, start + MAX_REPORTED_LENGTH).split(/[\s)>]/, 1);
    if (!found.has(address) && SCHEME.test(address) && !isSafeLink(address)) found.add(address);
  }
  if (found.size === 0) return [];
  const patterns = [...found];
  const text = document.content.map(textOf).join('\n');
  const inSource = countNonOverlapping(patterns, source);
  const inText = countNonOverlapping(patterns, text);
  return patterns.filter((_, index) => (inSource[index] ?? 0) > (inText[index] ?? 0));
}

/**
 * Counts non-overlapping occurrences of each pattern in one pass over `text`, as `split` does, by
 * walking a shared prefix tree instead of scanning `text` once per pattern.
 */
function countNonOverlapping(patterns: readonly string[], text: string): number[] {
  const children: (Map<string, number> | undefined)[] = [undefined];
  const terminal: number[] = [-1];
  let maxLength = 0;
  for (const [index, pattern] of patterns.entries()) {
    let node = 0;
    for (let at = 0; at < pattern.length; at += 1) {
      const char = pattern.charAt(at);
      let next = children[node]?.get(char);
      if (next === undefined) {
        next = children.length;
        children.push(undefined);
        terminal.push(-1);
        (children[node] ??= new Map()).set(char, next);
      }
      node = next;
    }
    terminal[node] = index;
    if (pattern.length > maxLength) maxLength = pattern.length;
  }

  const counts = new Array<number>(patterns.length).fill(0);
  const nextFree = new Array<number>(patterns.length).fill(0);
  for (let start = 0; start < text.length; start += 1) {
    let node = 0;
    for (let pos = start; pos < text.length && pos - start < maxLength; pos += 1) {
      const next = children[node]?.get(text.charAt(pos));
      if (next === undefined) break;
      node = next;
      const index = terminal[node] ?? -1;
      if (index >= 0 && start >= (nextFree[index] ?? 0)) {
        counts[index] = (counts[index] ?? 0) + 1;
        nextFree[index] = start + (patterns[index]?.length ?? 0);
      }
    }
  }
  return counts;
}
