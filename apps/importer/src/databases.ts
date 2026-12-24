import { posix } from 'node:path';
import { NotNoteError } from '@notnote/shared';
import { countRows, readHeader } from './csv.js';
import { readDatabaseName, type DatabaseName } from './database-name.js';
import { openHtmlExport, reading } from './inspect.js';
import type { ExportFile } from './zip.js';

interface DatabaseIdentity {
  readonly title: string;
  readonly id: string;
}

export interface ExportedDatabase extends DatabaseIdentity {
  readonly rows: number;
  readonly dataSources: number;
}

export interface DatabaseProperties extends DatabaseIdentity {
  readonly properties: readonly string[];
}

interface DatabaseFile extends DatabaseName {
  readonly file: ExportFile;
}

export function listDatabases(path: string): ExportedDatabase[] {
  return [...databaseFiles(path)].map(([id, files]) => readDatabase(id, files)).sort(byTitleThenId);
}

export function listProperties(path: string): DatabaseProperties[] {
  return [...databaseFiles(path)]
    .map(([id, files]) => readProperties(id, files))
    .sort(byTitleThenId);
}

function databaseFiles(path: string): Map<string, DatabaseFile[]> {
  const filesById = new Map<string, DatabaseFile[]>();
  for (const file of openHtmlExport(path).counted) {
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

function readProperties(id: string, files: readonly DatabaseFile[]): DatabaseProperties {
  const counted = filesToCount(files);
  return {
    title: counted[0]?.title ?? '',
    id,
    properties: [...new Set(counted.flatMap(({ file }) => readPropertyNames(file)))],
  };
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

function byTitleThenId(a: DatabaseIdentity, b: DatabaseIdentity): number {
  if (a.title !== b.title) {
    return a.title < b.title ? -1 : 1;
  }
  return a.id < b.id ? -1 : 1;
}
