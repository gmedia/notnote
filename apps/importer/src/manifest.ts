import { createHash } from 'node:crypto';
import { readProperties } from './databases.js';
import { reading } from './inspect.js';
import { findContent } from './links.js';
import { pageTitle } from './pages.js';

export interface ManifestPage {
  readonly title: string;
  readonly id: string;
  readonly sha256: string;
}

export interface ManifestDatabase {
  readonly title: string;
  readonly id: string;
  readonly sha256: string;
}

export interface ExportManifest {
  readonly pages: readonly ManifestPage[];
  readonly databases: readonly ManifestDatabase[];
}

interface GroupedPage {
  readonly title: string;
  readonly fingerprints: Set<string>;
}

export function readManifest(path: string): ExportManifest {
  const { pages, databases } = readProperties(path, () => undefined);
  const grouped = new Map<string, GroupedPage>();
  for (const { file, name, id } of pages) {
    const html = reading(file.name, file.readText);
    const title = pageTitle(html, name);
    const page = grouped.get(id) ?? { title, fingerprints: new Set() };
    page.fingerprints.add(fingerprint(title, html));
    grouped.set(id, page);
  }

  return {
    pages: [...grouped]
      .map(([id, { title, fingerprints }]) => ({
        title,
        id,
        sha256: pageHash(fingerprints),
      }))
      .sort(byId),
    databases: databases
      .map(({ title, id, properties }) => ({
        title,
        id,
        sha256: schemaHash(properties),
      }))
      .sort(byId),
  };
}

function fingerprint(title: string, html: string): string {
  return sha256(JSON.stringify([title, findContent(html)]));
}

function pageHash(fingerprints: ReadonlySet<string>): string {
  return sha256(JSON.stringify([...fingerprints].sort()));
}

function schemaHash(
  properties: readonly { readonly name: string; readonly type: string | undefined }[],
): string {
  return sha256(JSON.stringify(properties.map(({ name, type }) => [name, type ?? null])));
}

function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

function byId(a: { readonly id: string }, b: { readonly id: string }): number {
  if (a.id === b.id) {
    return 0;
  }
  return a.id < b.id ? -1 : 1;
}
