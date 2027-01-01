import { MAX_MARKDOWN_FILE_BYTES, MAX_MARKDOWN_FILES } from './markdown-files.js';
import type { MarkdownImportInput } from './markdown-files.js';

function isMarkdownName(name: string): boolean {
  return name.toLowerCase().endsWith('.md');
}

/**
 * Reads the browser's chosen files without touching disk or the network.
 *
 * Files that are not `.md` or are over the size limit are passed without bytes, so they are refused
 * without reading them. A selection over the file limit is passed the same way, because the planner
 * refuses the whole batch first.
 */
export async function readMarkdownInputs(
  files: readonly File[],
  signal?: AbortSignal,
): Promise<readonly MarkdownImportInput[]> {
  if (files.length > MAX_MARKDOWN_FILES) {
    return files.map((file) => ({ name: file.name, size: file.size }));
  }
  const inputs: MarkdownImportInput[] = [];
  for (const file of files) {
    if (signal?.aborted === true) {
      inputs.push({ name: file.name, size: file.size });
      continue;
    }
    if (!isMarkdownName(file.name) || file.size > MAX_MARKDOWN_FILE_BYTES) {
      inputs.push({ name: file.name, size: file.size });
      continue;
    }
    try {
      const bytes = new Uint8Array(await file.arrayBuffer());
      inputs.push({ name: file.name, size: file.size, bytes });
    } catch {
      inputs.push({ name: file.name, size: file.size });
    }
  }
  return inputs;
}

/** The files of a drop when it has files; else `null`. Non-Markdown files stay for a refusal. */
export function markdownFilesFromTransfer(transfer: DataTransfer | null): readonly File[] | null {
  if (transfer === null || transfer.files.length === 0) return null;
  return Array.from(transfer.files);
}

export function hasMarkdownFile(files: readonly File[]): boolean {
  return files.some((file) => isMarkdownName(file.name));
}
