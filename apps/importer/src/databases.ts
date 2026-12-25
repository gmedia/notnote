import { posix } from 'node:path';
import { NotNoteError } from '@notnote/shared';
import { countRows, readHeader } from './csv.js';
import { readDatabaseName, type DatabaseFile } from './database-name.js';
import { findPages, openHtmlExport, reading, type PageFile } from './inspect.js';
import { findPropertyRows, type PropertyRow } from './links.js';
import { copyWithoutPage } from './pages.js';
import { findRowPages, type RowPage } from './row-pages.js';
import type { ExportFile } from './zip.js';

export interface DatabaseIdentity {
  readonly title: string;
  readonly id: string;
}

export interface ExportedDatabase extends DatabaseIdentity {
  readonly rows: number;
  readonly dataSources: number;
}

export interface ExportedDataSource {
  readonly database: DatabaseIdentity;
  readonly title: string;
  readonly id: string;
  readonly rows: number;
}

export interface ExportDataSources {
  readonly databases: number;
  readonly dataSources: readonly ExportedDataSource[];
}

export interface DatabaseProperty {
  readonly name: string;
  readonly type: string | undefined;
}

export interface DatabaseProperties extends DatabaseIdentity {
  readonly properties: readonly DatabaseProperty[];
}

export interface ExportedProperties {
  readonly databases: readonly DatabaseProperties[];
  readonly pages: readonly PageFile[];
  readonly rowPages: readonly RowPage[];
}

interface DatabaseHeader extends DatabaseIdentity {
  readonly names: readonly string[];
}

type TypesByName = ReadonlyMap<string, Set<string>>;
type UseRows = (databaseId: string, rows: readonly PropertyRow[]) => void;

export function listDatabases(path: string): ExportedDatabase[] {
  return [...databaseFiles(openHtmlExport(path).counted)]
    .map(([id, files]) => readDatabase(id, files))
    .sort(byTitleThenId);
}

export function listDataSources(path: string): ExportDataSources {
  const filesById = databaseFiles(openHtmlExport(path).counted);
  const dataSources = [...filesById].flatMap(([id, files]) => {
    const counted = filesToCount(files);
    const database: DatabaseIdentity = { title: counted[0]?.title ?? '', id };
    return counted.flatMap(({ dataSourceId, dataSourceTitle, file }) =>
      dataSourceId === undefined
        ? []
        : [
            {
              database,
              title: dataSourceTitle ?? '',
              id: dataSourceId,
              rows: countRows(reading(file.name, file.readText)),
            },
          ],
    );
  });
  return { databases: filesById.size, dataSources: dataSources.sort(byDataSource) };
}

export function listProperties(path: string): readonly DatabaseProperties[] {
  return readProperties(path, () => undefined).databases;
}

export function readProperties(path: string, useRows: UseRows): ExportedProperties {
  return findProperties(openHtmlExport(path).counted, useRows);
}

export function findProperties(
  counted: readonly ExportFile[],
  useRows: UseRows,
): ExportedProperties {
  const filesById = databaseFiles(counted);
  const headers = [...filesById].map(([id, files]) => readDatabaseHeader(id, files));
  const rowPages = findRowPages(counted, filesById);
  const typesById = readTypes(headers, rowPages, useRows);

  const databases = headers
    .map(({ title, id, names }) => ({
      title,
      id,
      properties: names.map((name) => ({ name, type: typeOf(name, typesById.get(id)) })),
    }))
    .sort(byTitleThenId);
  return { databases, pages: findPages(counted), rowPages };
}

function databaseFiles(counted: readonly ExportFile[]): Map<string, DatabaseFile[]> {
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

function readDatabase(id: string, files: readonly DatabaseFile[]): ExportedDatabase {
  const counted = filesToCount(files);
  return {
    title: counted[0]?.title ?? '',
    id,
    rows: counted.reduce(
      (total, { file }) => total + countRows(reading(file.name, file.readText)),
      0,
    ),
    dataSources: counted.filter(({ dataSourceId }) => dataSourceId !== undefined).length,
  };
}

function readDatabaseHeader(id: string, files: readonly DatabaseFile[]): DatabaseHeader {
  const counted = filesToCount(files);
  return {
    title: counted[0]?.title ?? '',
    id,
    names: [...new Set(counted.flatMap(({ file }) => readPropertyNames(file)))],
  };
}

function readTypes(
  headers: readonly DatabaseHeader[],
  rowPages: readonly RowPage[],
  useRows: UseRows,
): ReadonlyMap<string, TypesByName> {
  const typesById = new Map(
    headers.map(({ id, names }) => [
      id,
      new Map(names.map((name) => [name.trim(), new Set<string>()])),
    ]),
  );

  for (const { file, databaseIds } of rowPages) {
    const rows = findPropertyRows(reading(file.name, file.readText));
    for (const id of databaseIds) {
      const typesByName = typesById.get(id);
      const knownRows = rows.filter(({ name }) => typesByName?.has(name));
      for (const { name, type } of knownRows) {
        const types = typesByName?.get(name);
        if (types !== undefined && !types.has(type)) {
          types.add(copyWithoutPage(type));
        }
      }
      useRows(id, knownRows);
    }
  }
  return typesById;
}

function typeOf(name: string, typesByName: TypesByName | undefined): string | undefined {
  const types = [...(typesByName?.get(name.trim()) ?? [])];
  return types.length === 1 ? types[0] : undefined;
}

function readPropertyNames({ name, readText }: ExportFile): string[] {
  const names = readHeader(reading(name, readText));
  if (names === undefined) {
    throw new NotNoteError(
      'unreadable',
      `Cannot read ${name}: a quote in its header is not closed`,
    );
  }
  return names;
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

export function byTitleThenId(a: DatabaseIdentity, b: DatabaseIdentity): number {
  if (a.title !== b.title) {
    return a.title < b.title ? -1 : 1;
  }
  return a.id < b.id ? -1 : 1;
}

function byDataSource(a: ExportedDataSource, b: ExportedDataSource): number {
  if (a.database.title === b.database.title && a.database.id === b.database.id) {
    if (a.title === b.title && a.id === b.id) {
      return 0;
    }
    return byTitleThenId(a, b);
  }
  return byTitleThenId(a.database, b.database);
}
