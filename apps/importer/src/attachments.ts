import { findAttachments, openHtmlExport, reading } from './inspect.js';

export interface ExportedAttachment {
  readonly path: string;
  readonly size: number;
}

export function listAttachments(path: string): ExportedAttachment[] {
  return findAttachments(openHtmlExport(path).counted)
    .map(({ name, readSize }) => ({ path: name, size: reading(name, readSize) }))
    .sort((a, b) => b.size - a.size);
}
