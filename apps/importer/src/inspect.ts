import {
  closeSync,
  lstatSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  statSync,
} from 'node:fs';
import { posix } from 'node:path';
import { NotNoteError } from '@notnote/shared';
import { readDatabaseName } from './database-name.js';
import { findLinks, percentDecode } from './links.js';
import { openZip, PIECE_SIZE, type ExportFile } from './zip.js';

const { basename, dirname, extname, join, normalize } = posix;

const PAGE_NAME = /^(.+) ([\da-f]{32})\.html$/is;
const MARKDOWN_NAME = /^.+ [\da-f]{32}\.md$/is;
const DATABASE_NAME_END = /_all$/;
const ID_END = /[\da-f]{32}$/;
const SITEMAP_NAME = /^index\.[hH][tT][mM][lL]$/;
const PART_NAME = /^Export-[^/]+-Part-\d+\.[zZ][iI][pP]$/;
const FIRST_PART_NAME = /^Export-.+-Part-1\.[zZ][iI][pP]$/s;
const ZIP_NAME = /\.zip$/i;
const SYSTEM_NAMES: ReadonlySet<string> = new Set(['.DS_Store', 'Thumbs.db']);
const SYSTEM_FOLDER = '__MACOSX';

export interface MissingFile {
  readonly page: string;
  readonly target: string;
}

export interface ExpiringLink {
  readonly page: string;
  readonly address: string;
}

export interface OutsideLink {
  readonly page: string;
  readonly address: string;
}

export interface ExportInspection {
  readonly pages: number;
  readonly databases: number;
  readonly attachments: number;
  readonly localLinks: number;
  readonly missing: readonly MissingFile[];
  readonly expiring: readonly ExpiringLink[];
  readonly outside: readonly OutsideLink[];
}

export interface FileTotals {
  readonly total: number;
  readonly retrieved: number;
  readonly missing: number;
  readonly expiring: number;
}

export interface ExportScan {
  readonly inspection: ExportInspection;
  readonly files: FileTotals;
}

export interface HtmlExport {
  readonly files: readonly ExportFile[];
  readonly exported: readonly ExportFile[];
  readonly counted: readonly ExportFile[];
}

export interface PageFile {
  readonly file: ExportFile;
  readonly name: string;
  readonly id: string;
}

interface OpenedExport {
  readonly files: readonly ExportFile[];
  readonly isFolder: boolean;
}

interface Classification {
  readonly databases: number;
  readonly attachments: readonly ExportFile[];
  readonly linkSources: readonly string[];
  readonly topFolders: ReadonlySet<string>;
}

export function inspectExport(path: string): ExportInspection {
  return scanExport(openHtmlExport(path)).inspection;
}

export function scanExport(
  { files, exported, counted }: HtmlExport,
  visit?: (page: PageFile, html: string) => void,
): ExportScan {
  const { databases, attachments, linkSources, topFolders } = classify(counted);
  const pages = findPages(counted);
  const listed = new Map(pages.map((page) => [page.file.name, page]));
  const sources = new Set(linkSources);
  const existing = new Set(files.map(({ name }) => name.normalize('NFC')));
  const exportedIds = idsInNames(namesOf(exported));
  const missing: MissingFile[] = [];
  const expiring: ExpiringLink[] = [];
  const outside: OutsideLink[] = [];
  const localFiles = new Set<string>();
  const expiringFiles = new Set<string>();
  let localLinks = 0;

  for (const { name: page, readText } of files.filter(({ name }) => sources.has(name))) {
    const html = reading(page, readText);
    const listedPage = listed.get(page);
    if (listedPage !== undefined) {
      visit?.(listedPage, html);
    }
    const links = findLinks(html);
    const targets = new Set(links.local.map((link) => resolveLink(page, link, existing)));
    localLinks += targets.size;
    for (const target of [...targets].sort()) {
      if (!existing.has(target)) {
        missing.push({ page, target });
      }
      if (isLinkedFile(target, topFolders)) {
        localFiles.add(target);
      }
    }
    for (const address of [...new Set(links.expiring)].sort()) {
      expiring.push({ page, address });
      expiringFiles.add(address);
    }
    if (PAGE_NAME.test(basename(page))) {
      const addresses = links.notionPages
        .filter(({ id }) => !exportedIds.has(id))
        .map(({ address }) => address);
      for (const address of [...new Set(addresses)].sort()) {
        outside.push({ page, address });
      }
    }
  }

  const retrieved = [...localFiles].filter((file) => existing.has(file)).length;
  return {
    inspection: {
      pages: pages.length,
      databases,
      attachments: attachments.length,
      localLinks,
      missing,
      expiring,
      outside,
    },
    files: {
      total: localFiles.size + expiringFiles.size,
      retrieved,
      missing: localFiles.size - retrieved,
      expiring: expiringFiles.size,
    },
  };
}

export function findPages(counted: readonly ExportFile[]): PageFile[] {
  const databaseIds = new Set(
    counted.map((file) => readDatabaseName(basename(file.name))?.databaseId),
  );
  return counted.flatMap((file) => {
    const [, name, writtenId] = PAGE_NAME.exec(basename(file.name)) ?? [];
    const id = writtenId?.toLowerCase();
    if (name === undefined || id === undefined || databaseIds.has(id)) {
      return [];
    }
    return [{ file, name, id }];
  });
}

export function findAttachments(counted: readonly ExportFile[]): readonly ExportFile[] {
  return classify(counted).attachments;
}

export function openHtmlExport(path: string): HtmlExport {
  const { files, isFolder } = openExport(path);
  const exported = files.filter(({ name }) => !dirname(name).split('/').includes(SYSTEM_FOLDER));
  checkHtmlExport(path, namesOf(exported));
  return { files, exported, counted: exported.filter(({ name }) => isCounted(name, isFolder)) };
}

function namesOf(files: readonly ExportFile[]): string[] {
  return files.map(({ name }) => name);
}

function openExport(path: string): OpenedExport {
  const stats = reading(path, () => statSync(path, { throwIfNoEntry: false }));
  if (stats === undefined) {
    throw new NotNoteError('export_not_found', `Cannot inspect ${path}: it does not exist`);
  }
  if (stats.isDirectory()) {
    const files = listFiles(path).map((name) => ({
      name,
      readText: () => readFileSync(`${path}/${name}`, 'utf8'),
      readSize: () => lstatSync(`${path}/${name}`).size,
      readPieces: () => readFilePieces(`${path}/${name}`),
    }));
    return { files, isFolder: true };
  }
  if (stats.isFile() && ZIP_NAME.test(path)) {
    return { files: reading(path, () => openZip(path, stats.size)), isFolder: false };
  }
  throw new NotNoteError('export_not_a_folder', `Cannot inspect ${path}: it is not a folder`);
}

function* readFilePieces(path: string): Generator<Buffer> {
  const file = openSync(path, 'r');
  try {
    const buffer = Buffer.allocUnsafe(PIECE_SIZE);
    for (let size = readSync(file, buffer); size > 0; size = readSync(file, buffer)) {
      yield buffer.subarray(0, size);
    }
  } finally {
    closeSync(file);
  }
}

function checkHtmlExport(path: string, files: readonly string[]): void {
  const hasFile = (pattern: RegExp) => files.some((file) => pattern.test(basename(file)));
  if (hasFile(PAGE_NAME)) {
    return;
  }

  let reason = 'no file is named "<title> <id>.html"';
  if (hasFile(MARKDOWN_NAME)) {
    reason = 'this is a Markdown export, export it from Notion as HTML';
  } else if (hasFile(FIRST_PART_NAME)) {
    reason = 'unzip the Export-...-Part-....zip files first';
  }
  throw new NotNoteError('no_html_page', `No Notion page found in ${path}: ${reason}`);
}

function listFiles(root: string): string[] {
  const files: string[] = [];

  const walk = (folder: string): void => {
    const entries = reading(folder || root, () =>
      readdirSync(`${root}/${folder}`, { withFileTypes: true }),
    );
    entries.sort((a, b) => (a.name < b.name ? -1 : 1));
    for (const entry of entries) {
      const file = join(folder, entry.name);
      if (entry.isDirectory()) {
        walk(file);
      } else if (entry.isFile()) {
        files.push(file);
      }
    }
  };

  walk('');
  return files.sort();
}

function isCounted(file: string, isInFolder: boolean): boolean {
  const isLeftoverPart = isInFolder && PART_NAME.test(file);
  return !SYSTEM_NAMES.has(basename(file)) && !isLeftoverPart;
}

function classify(files: readonly ExportFile[]): Classification {
  const databaseIds = new Set<string>();
  const topFolders = new Set<string>();
  let topDepth = Infinity;

  for (const file of namesOf(files)) {
    const name = basename(file);
    const databaseId = readDatabaseName(name)?.databaseId;
    if (databaseId !== undefined) {
      databaseIds.add(databaseId);
    } else if (!PAGE_NAME.test(name)) {
      continue;
    }

    const depth = file.split('/').length;
    if (depth < topDepth) {
      topDepth = depth;
      topFolders.clear();
    }
    if (depth === topDepth) {
      topFolders.add(dirname(file));
    }
  }

  const linkSources: string[] = [];
  const attachments: ExportFile[] = [];

  for (const file of files) {
    const name = basename(file.name);
    if (PAGE_NAME.test(name)) {
      linkSources.push(file.name);
    } else if (SITEMAP_NAME.test(name) && topFolders.has(dirname(file.name))) {
      linkSources.push(file.name);
    } else if (readDatabaseName(name) === undefined) {
      attachments.push(file);
    }
  }

  return {
    databases: databaseIds.size,
    attachments,
    linkSources,
    topFolders: new Set([...topFolders].map((folder) => folder.normalize('NFC'))),
  };
}

function isLinkedFile(target: string, topFolders: ReadonlySet<string>): boolean {
  const name = basename(target);
  const isSitemap = SITEMAP_NAME.test(name) && topFolders.has(dirname(target));
  return !isSitemap && !PAGE_NAME.test(name) && readDatabaseName(name) === undefined;
}

function idsInNames(files: readonly string[]): Set<string> {
  const ids = new Set<string>();
  const names = new Set<string>();
  for (const file of files) {
    const databaseId = readDatabaseName(basename(file))?.databaseId;
    if (databaseId !== undefined) {
      ids.add(databaseId);
    }
    names.add(basename(file, extname(file)).replace(DATABASE_NAME_END, ''));
    for (const folder of dirname(file).split('/')) {
      names.add(folder);
    }
  }

  for (const name of names) {
    const id = ID_END.exec(name.replaceAll('-', '').toLowerCase())?.[0];
    if (id !== undefined) {
      ids.add(id);
    }
  }
  return ids;
}

function resolveLink(page: string, link: string, existing: ReadonlySet<string>): string {
  const asWritten = resolvePath(page, link);
  if (existing.has(asWritten)) {
    return asWritten;
  }

  const cutAt = link.search(/[?#]/);
  const linkPath = cutAt === -1 ? link : link.slice(0, cutAt);
  return linkPath === '' ? page.normalize('NFC') : resolvePath(page, percentDecode(linkPath));
}

function resolvePath(page: string, linkPath: string): string {
  const resolved = linkPath.startsWith('/') ? normalize(linkPath) : join(dirname(page), linkPath);
  return resolved.normalize('NFC');
}

export function reading<T>(name: string, read: () => T): T {
  try {
    return read();
  } catch (error) {
    if (error instanceof NotNoteError || !hasErrorCode(error)) {
      throw error;
    }
    throw new NotNoteError('unreadable', `Cannot read ${name}: ${error.code}`, { cause: error });
  }
}

function hasErrorCode(error: unknown): error is Error & { readonly code: string } {
  return error instanceof Error && 'code' in error && typeof error.code === 'string';
}
