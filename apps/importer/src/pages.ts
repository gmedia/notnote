import { findPages, openHtmlExport, reading } from './inspect.js';
import { findTitle } from './links.js';
import type { ExportFile } from './zip.js';

const EXPORT_FOLDER = /^Export-[\da-fA-F]{8}(?:-[\da-fA-F]{4}){3}-[\da-fA-F]{12}$/;

export interface ExportedPage {
  readonly title: string;
  readonly id: string;
  readonly folder: string;
}

export function listPages(path: string): ExportedPage[] {
  return findPages(openHtmlExport(path).counted).map(({ file, name, id }) => ({
    title: pageTitle(reading(file.name, file.readText), name),
    id,
    folder: folderOf(file),
  }));
}

export function pageTitle(html: string, nameInFile: string): string {
  const title = findTitle(html);
  return title === undefined || title.trim() === '' ? nameInFile : copyWithoutPage(title);
}

export function copyWithoutPage(text: string): string {
  return Buffer.from(text).toString();
}

export function folderOf({ name }: Pick<ExportFile, 'name'>): string {
  const folders = name.split('/').slice(0, -1);
  return folders.slice(EXPORT_FOLDER.test(folders[0] ?? '') ? 1 : 0).join('/');
}
