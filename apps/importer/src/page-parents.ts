import { posix } from 'node:path';
import { readDatabaseName, type DatabaseFile } from './database-name.js';
import { byTitleThenId, type DatabaseIdentity } from './databases.js';
import { findPages, openHtmlExport, reading, type PageFile } from './inspect.js';
import { pageTitle } from './pages.js';
import { findRowPages } from './row-pages.js';
import type { ExportFile } from './zip.js';

const EXPORT_FOLDER = /^Export-[\da-fA-F]{8}(?:-[\da-fA-F]{4}){3}-[\da-fA-F]{12}$/;
const FOLDER_ID_END = / (?:[\da-f]{32}|[\da-f]{4}-[\da-f]{4})\/$/i;

export type PageParent =
  | { readonly kind: 'workspace' }
  | { readonly kind: 'page'; readonly title: string; readonly id: string }
  | { readonly kind: 'database'; readonly title: string; readonly id: string }
  | { readonly kind: 'unknown'; readonly folder: string };

export interface PageWithParents {
  readonly title: string;
  readonly id: string;
  readonly parents: readonly PageParent[];
}

export function listPageParents(path: string): PageWithParents[] {
  const { counted } = openHtmlExport(path);
  const pages = findPages(counted);
  const titles = new Map(
    pages.map(({ file, name }) => [file.name, pageTitle(reading(file.name, file.readText), name)]),
  );
  const databaseFilesById = groupDatabaseFiles(counted);
  const databaseIdentities = new Map(
    [...databaseFilesById].map(([id, files]) => [
      id,
      { title: filesToCount(files)[0]?.title ?? '', id },
    ]),
  );
  const rowDatabasesByFile = new Map(
    findRowPages(counted, databaseFilesById).map(({ file, databaseIds }) => [
      file.name,
      databaseIds,
    ]),
  );
  const parentFilesByFolder = findParentPageFolders(counted, pages);
  const listed = pages.map((page) => {
    const rowDatabases = rowDatabasesByFile.get(page.file.name);
    const parents =
      rowDatabases !== undefined
        ? [...rowDatabases].map((id) => databaseParent(id, databaseIdentities)).sort(byParent)
        : pageParentsOf(page.file, parentFilesByFolder, titles);
    return {
      title: titles.get(page.file.name) ?? page.name,
      id: page.id,
      parents,
    };
  });
  return listed.sort(byPage);
}

function pageParentsOf(
  file: ExportFile,
  parentFilesByFolder: ReadonlyMap<string, ReadonlyMap<string, PageFile>>,
  titles: ReadonlyMap<string, string>,
): PageParent[] {
  const matches = parentFilesByFolder.get(rawFolderOf(file));
  if (matches !== undefined && matches.size > 0) {
    return [...matches]
      .map(([id, parentFile]): PageParent => ({
        kind: 'page',
        title: titles.get(parentFile.file.name) ?? parentFile.name,
        id,
      }))
      .sort(byParent);
  }
  const folder = displayFolderOf(file);
  return folder === '' ? [{ kind: 'workspace' }] : [{ kind: 'unknown', folder }];
}

function databaseParent(id: string, identities: ReadonlyMap<string, DatabaseIdentity>): PageParent {
  const identity = identities.get(id) ?? { title: '', id };
  return { kind: 'database', title: identity.title, id: identity.id };
}

function findParentPageFolders(
  counted: readonly ExportFile[],
  pages: readonly PageFile[],
): Map<string, Map<string, PageFile>> {
  const pagesById = new Map<string, PageFile[]>();
  for (const page of pages) {
    const files = pagesById.get(page.id) ?? [];
    files.push(page);
    pagesById.set(page.id, files);
  }

  const foldersByName = new Map<string, Set<string>>();
  for (const folder of allFolders(counted)) {
    addTo(foldersByName, folder.replace(FOLDER_ID_END, toLowerCase), folder);
  }

  const foldersById = new Map<string, Set<string>>();
  const filesByFolder = new Map<string, Map<string, PageFile>>();
  for (const [id, files] of pagesById) {
    for (const file of files) {
      const start = `${rawFolderOf(file.file)}${file.name}`;
      for (const name of [`${start} ${id}/`, `${start} ${id.slice(0, 4)}-${id.slice(-4)}/`]) {
        for (const folder of foldersByName.get(name) ?? []) {
          addTo(foldersById, id, folder);
          addFile(filesByFolder, folder, id, file);
        }
      }
    }
  }

  const foldersWithId = new Set([...foldersById.values()].flatMap((folders) => [...folders]));
  const idsByTitleFolder = new Map<string, Set<string>>();
  const filesByTitleFolder = new Map<string, Map<string, PageFile>>();
  for (const [id, files] of pagesById) {
    if (!foldersById.has(id)) {
      for (const file of files) {
        const folder = `${rawFolderOf(file.file)}${file.name}/`;
        addTo(idsByTitleFolder, folder, id);
        addFile(filesByTitleFolder, folder, id, file);
      }
    }
  }
  for (const [folder, ids] of idsByTitleFolder) {
    if (ids.size === 1 && !foldersWithId.has(folder)) {
      for (const id of ids) {
        addTo(foldersById, id, folder);
        const file = filesByTitleFolder.get(folder)?.get(id);
        if (file !== undefined) {
          addFile(filesByFolder, folder, id, file);
        }
      }
    }
  }
  return filesByFolder;
}

function groupDatabaseFiles(counted: readonly ExportFile[]): Map<string, DatabaseFile[]> {
  const filesById = new Map<string, DatabaseFile[]>();
  for (const file of counted) {
    const name = readDatabaseName(posix.basename(file.name));
    if (name !== undefined) {
      const files = filesById.get(name.databaseId) ?? [];
      files.push({ ...name, file });
      filesById.set(name.databaseId, files);
    }
  }
  return filesById;
}

function filesToCount(files: readonly DatabaseFile[]): DatabaseFile[] {
  const best = new Map<string | undefined, DatabaseFile>();
  for (const file of files) {
    const current = best.get(file.dataSourceId);
    if (current === undefined || (file.hasAllRows && !current.hasAllRows)) {
      best.set(file.dataSourceId, file);
    }
  }

  const plain = best.get(undefined);
  best.delete(undefined);
  if (plain !== undefined && best.size < 2) {
    return [plain];
  }
  const counted = new Set(best.values());
  return files.filter((file) => counted.has(file));
}

function allFolders(files: readonly ExportFile[]): Set<string> {
  const folders = new Set<string>();
  for (const file of files) {
    let folder = rawFolderOf(file);
    while (folder !== '' && !folders.has(folder)) {
      folders.add(folder);
      folder = folder.slice(0, folder.lastIndexOf('/', folder.length - 2) + 1);
    }
  }
  return folders;
}

function rawFolderOf({ name }: ExportFile): string {
  return name.slice(0, name.lastIndexOf('/') + 1);
}

function displayFolderOf({ name }: ExportFile): string {
  const folders = name.split('/').slice(0, -1);
  return folders.slice(EXPORT_FOLDER.test(folders[0] ?? '') ? 1 : 0).join('/');
}

function byPage(a: PageWithParents, b: PageWithParents): number {
  if (a.title === b.title && a.id === b.id) {
    return 0;
  }
  return byTitleThenId(a, b);
}

function byParent(a: PageParent, b: PageParent): number {
  const titleA = parentTitle(a);
  const titleB = parentTitle(b);
  const idA = parentId(a);
  const idB = parentId(b);
  if (titleA === titleB && idA === idB) {
    return 0;
  }
  return byTitleThenId({ title: titleA, id: idA }, { title: titleB, id: idB });
}

function parentTitle(parent: PageParent): string {
  if (parent.kind === 'page' || parent.kind === 'database') {
    return parent.title;
  }
  return parent.kind === 'unknown' ? parent.folder : '';
}

function parentId(parent: PageParent): string {
  return parent.kind === 'page' || parent.kind === 'database' ? parent.id : '';
}

function toLowerCase(text: string): string {
  return text.toLowerCase();
}

function addTo(sets: Map<string, Set<string>>, key: string, value: string): void {
  const values = sets.get(key) ?? new Set();
  values.add(value);
  sets.set(key, values);
}

function addFile(
  filesByFolder: Map<string, Map<string, PageFile>>,
  folder: string,
  id: string,
  file: PageFile,
): void {
  const files = filesByFolder.get(folder) ?? new Map<string, PageFile>();
  if (!files.has(id)) {
    files.set(id, file);
  }
  filesByFolder.set(folder, files);
}
