import { readdirSync, readFileSync, statSync } from 'node:fs';
import { posix } from 'node:path';
import { NotNoteError } from '@notnote/shared';
import { findLinks } from './links.js';

const { basename, dirname, join, normalize } = posix;

const PAGE_NAME = /^.+ ([\da-f]{32})\.html$/is;
const DATABASE_NAME = /^.+ ([\da-fA-F]{32})(?:_all)?\.[cC][sS][vV]$/s;
const MARKDOWN_NAME = /^.+ [\da-f]{32}\.md$/is;
const SITEMAP_NAME = /^index\.[hH][tT][mM][lL]$/;
const PART_NAME = /^Export-.+-Part-\d+\.[zZ][iI][pP]$/s;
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

export interface ExportInspection {
  readonly pages: number;
  readonly databases: number;
  readonly attachments: number;
  readonly localLinks: number;
  readonly missing: readonly MissingFile[];
  readonly expiring: readonly ExpiringLink[];
}

interface Classification {
  readonly pages: number;
  readonly databases: number;
  readonly attachments: number;
  readonly linkSources: readonly string[];
}

export function inspectExport(folder: string): ExportInspection {
  checkFolder(folder);
  const files = listFiles(folder);
  const exported = files.filter((file) => !dirname(file).split('/').includes(SYSTEM_FOLDER));
  checkHtmlExport(folder, exported);

  const { linkSources, ...counts } = classify(exported.filter(isCounted));
  const existing = new Set(files.map((file) => file.normalize('NFC')));
  const missing: MissingFile[] = [];
  const expiring: ExpiringLink[] = [];
  let localLinks = 0;

  for (const page of linkSources) {
    const html = reading(page, () => readFileSync(`${folder}/${page}`, 'utf8'));
    const links = findLinks(html);
    const targets = new Set(links.local.map((link) => resolveLink(page, link, existing)));
    localLinks += targets.size;
    for (const target of [...targets].sort()) {
      if (!existing.has(target)) {
        missing.push({ page, target });
      }
    }
    for (const address of [...new Set(links.expiring)].sort()) {
      expiring.push({ page, address });
    }
  }

  return { ...counts, localLinks, missing, expiring };
}

function checkFolder(folder: string): void {
  const stats = reading(folder, () => statSync(folder, { throwIfNoEntry: false }));
  if (stats === undefined) {
    throw new NotNoteError('export_not_found', `Cannot inspect ${folder}: it does not exist`);
  }
  if (stats.isDirectory()) {
    return;
  }
  if (ZIP_NAME.test(folder)) {
    throw new NotNoteError(
      'export_is_zipped',
      `Cannot inspect ${folder}: it is a .zip file, unzip it first`,
    );
  }
  throw new NotNoteError('export_not_a_folder', `Cannot inspect ${folder}: it is not a folder`);
}

function checkHtmlExport(folder: string, files: readonly string[]): void {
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
  throw new NotNoteError('no_html_page', `No Notion page found in ${folder}: ${reason}`);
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

function isCounted(file: string): boolean {
  const name = basename(file);
  return !SYSTEM_NAMES.has(name) && !PART_NAME.test(name);
}

function classify(files: readonly string[]): Classification {
  const databaseIds = new Set<string>();
  const topFolders = new Set<string>();
  let topDepth = Infinity;

  for (const file of files) {
    const name = basename(file);
    const databaseId = idIn(name, DATABASE_NAME);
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
  let pages = 0;
  let attachments = 0;

  for (const file of files) {
    const name = basename(file);
    const pageId = idIn(name, PAGE_NAME);
    if (pageId !== undefined) {
      linkSources.push(file);
      pages += databaseIds.has(pageId) ? 0 : 1;
    } else if (SITEMAP_NAME.test(name) && topFolders.has(dirname(file))) {
      linkSources.push(file);
    } else if (!DATABASE_NAME.test(name)) {
      attachments += 1;
    }
  }

  return { pages, databases: databaseIds.size, attachments, linkSources };
}

function idIn(name: string, pattern: RegExp): string | undefined {
  return pattern.exec(name)?.[1]?.toLowerCase();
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

function percentDecode(text: string): string {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}

function reading<T>(name: string, read: () => T): T {
  try {
    return read();
  } catch (error) {
    if (!hasErrorCode(error)) {
      throw error;
    }
    throw new NotNoteError('unreadable', `Cannot read ${name}: ${error.code}`, { cause: error });
  }
}

function hasErrorCode(error: unknown): error is Error & { readonly code: string } {
  return error instanceof Error && 'code' in error && typeof error.code === 'string';
}
