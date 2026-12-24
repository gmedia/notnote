import type { DatabaseFile } from './database-name.js';
import { findPages } from './inspect.js';
import type { ExportFile } from './zip.js';

const FOLDER_ID_END = / (?:[\da-f]{32}|[\da-f]{4}-[\da-f]{4})\/$/i;

export interface RowPage {
  readonly file: ExportFile;
  readonly id: string;
  readonly databaseIds: ReadonlySet<string>;
}

type FilesById = ReadonlyMap<string, readonly DatabaseFile[]>;

export function findRowPages(counted: readonly ExportFile[], filesById: FilesById): RowPage[] {
  const idsByFolder = findRowFolders(counted, filesById);
  return findPages(counted).flatMap(({ file, id }) => {
    const databaseIds = idsByFolder.get(folderOf(file));
    return databaseIds === undefined ? [] : [{ file, id, databaseIds }];
  });
}

function findRowFolders(
  counted: readonly ExportFile[],
  filesById: FilesById,
): ReadonlyMap<string, ReadonlySet<string>> {
  const foldersById = findFoldersWithId(counted, filesById);
  const foldersWithId = new Set([...foldersById.values()].flatMap((folders) => [...folders]));

  const idsByTitleFolder = new Map<string, Set<string>>();
  for (const [id, files] of filesById) {
    if (!foldersById.has(id)) {
      for (const file of files) {
        addTo(idsByTitleFolder, titleFolderOf(file), id);
      }
    }
  }
  for (const [folder, ids] of idsByTitleFolder) {
    if (ids.size === 1 && !foldersWithId.has(folder)) {
      for (const id of ids) {
        addTo(foldersById, id, folder);
      }
    }
  }

  const idsByFolder = new Map<string, Set<string>>();
  for (const [id, folders] of foldersById) {
    for (const folder of folders) {
      addTo(idsByFolder, folder, id);
      for (const { dataSourceTitle } of filesById.get(id) ?? []) {
        if (dataSourceTitle !== undefined) {
          addTo(idsByFolder, `${folder}${dataSourceTitle}/`, id);
        }
      }
    }
  }
  return idsByFolder;
}

function findFoldersWithId(
  counted: readonly ExportFile[],
  filesById: FilesById,
): Map<string, Set<string>> {
  const foldersByName = new Map<string, Set<string>>();
  for (const folder of allFolders(counted)) {
    addTo(foldersByName, folder.replace(FOLDER_ID_END, toLowerCase), folder);
  }

  const foldersById = new Map<string, Set<string>>();
  for (const [id, files] of filesById) {
    for (const file of files) {
      const start = `${folderOf(file.file)}${file.title}`;
      for (const name of [`${start} ${id}/`, `${start} ${id.slice(0, 4)}-${id.slice(-4)}/`]) {
        for (const folder of foldersByName.get(name) ?? []) {
          addTo(foldersById, id, folder);
        }
      }
    }
  }
  return foldersById;
}

function allFolders(files: readonly ExportFile[]): Set<string> {
  const folders = new Set<string>();
  for (const file of files) {
    let folder = folderOf(file);
    while (folder !== '' && !folders.has(folder)) {
      folders.add(folder);
      folder = folder.slice(0, folder.lastIndexOf('/', folder.length - 2) + 1);
    }
  }
  return folders;
}

function titleFolderOf({ file, title }: DatabaseFile): string {
  return `${folderOf(file)}${title}/`;
}

function folderOf({ name }: ExportFile): string {
  return name.slice(0, name.lastIndexOf('/') + 1);
}

function toLowerCase(text: string): string {
  return text.toLowerCase();
}

function addTo(sets: Map<string, Set<string>>, key: string, value: string): void {
  const values = sets.get(key) ?? new Set();
  values.add(value);
  sets.set(key, values);
}
