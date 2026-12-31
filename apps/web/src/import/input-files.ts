import type { MarkdownExportFile } from './plan-markdown-export.js';
import { readZipEntries } from './zip.js';
import type { ZipLimits } from './zip.js';

const decoder = new TextDecoder();

function isZipName(name: string): boolean {
  return name.toLowerCase().endsWith('.zip');
}

function isMarkdownOrCsv(name: string): boolean {
  const lower = name.toLowerCase();
  return lower.endsWith('.md') || lower.endsWith('.csv');
}

/** Converts ZIP entries to planner files: text for `.md`/`.csv`, bytes and size for attachments. */
export function exportFilesFromZipEntries(
  entries: readonly { readonly path: string; readonly data: Uint8Array }[],
): MarkdownExportFile[] {
  return entries.map(({ path, data }): MarkdownExportFile => {
    if (isMarkdownOrCsv(path)) return { path, text: decoder.decode(data) };
    return { path, size: data.byteLength, data };
  });
}

export async function exportFilesFromZipBytes(
  bytes: Uint8Array,
  zipLimits?: Partial<ZipLimits>,
): Promise<MarkdownExportFile[]> {
  const entries = await readZipEntries(bytes, zipLimits);
  return exportFilesFromZipEntries(entries);
}

/**
 * Reads the browser's chosen files into planner files before anything is created in the workspace.
 *
 * Either one `.zip` archive or loose `.md` and `.csv` files may be chosen. Anything else, or a mix
 * of a zip and loose files, throws a user-readable `Error` before any network request is made.
 */
export async function collectExportFiles(
  files: readonly File[],
  zipLimits?: Partial<ZipLimits>,
): Promise<MarkdownExportFile[]> {
  if (files.length === 0) {
    throw new Error('Choose a Notion .zip export or .md and .csv files first.');
  }
  const zipFiles = files.filter((file) => isZipName(file.name));
  if (zipFiles.length > 0) {
    if (zipFiles.length > 1 || zipFiles.length !== files.length) {
      throw new Error(
        'Choose one .zip file at a time, or choose loose .md and .csv files without a .zip.',
      );
    }
    const [zip] = zipFiles;
    if (zip === undefined) throw new Error('No ZIP file was chosen.');
    const bytes = new Uint8Array(await zip.arrayBuffer());
    return exportFilesFromZipBytes(bytes, zipLimits);
  }

  for (const file of files) {
    if (!isMarkdownOrCsv(file.name)) {
      throw new Error(
        `Unsupported file "${file.name}". Choose a .zip archive or .md and .csv files.`,
      );
    }
  }
  const out: MarkdownExportFile[] = [];
  for (const file of files) {
    const relative: unknown = file.webkitRelativePath;
    const path = typeof relative === 'string' && relative !== '' ? relative : file.name;
    out.push({ path, text: await file.text() });
  }
  return out;
}
