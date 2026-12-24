import { createHash } from 'node:crypto';
import { NotNoteError } from '@notnote/shared';
import { findAttachments, openHtmlExport, reading } from './inspect.js';

const UNLISTABLE_PATH = /^-$|\p{Cc}/u;

export interface ExportedChecksum {
  readonly path: string;
  readonly sha256: string;
}

export interface ChecksumOptions {
  readonly asTextList: boolean;
}

export function listChecksums(path: string, { asTextList }: ChecksumOptions): ExportedChecksum[] {
  const attachments = findAttachments(openHtmlExport(path).counted);
  const unlistable = attachments.find(({ name }) => UNLISTABLE_PATH.test(name));
  if (asTextList && unlistable !== undefined) {
    throw new NotNoteError(
      'path_not_listable',
      `Cannot list ${unlistable.name}: a checksums list cannot hold this path, add --json`,
    );
  }
  return attachments.map(({ name, readPieces }) => ({
    path: name,
    sha256: reading(name, () => sha256(readPieces())),
  }));
}

function sha256(pieces: Iterable<Buffer>): string {
  const hash = createHash('sha256');
  for (const piece of pieces) {
    hash.update(piece);
  }
  return hash.digest('hex');
}
