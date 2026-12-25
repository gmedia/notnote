import { listChecksums } from './checksums.js';

export interface AttachmentChange {
  readonly change: 'added' | 'removed' | 'changed';
  readonly path: string;
  readonly previousSha256: string | null;
  readonly sha256: string | null;
}

export interface ChecksumComparison {
  readonly attachments: readonly AttachmentChange[];
  readonly unchanged: number;
}

export function compareChecksums(oldPath: string, newPath: string): ChecksumComparison {
  const oldChecksums = checksumsByPath(oldPath);
  const newChecksums = checksumsByPath(newPath);
  const added: AttachmentChange[] = [];
  const removed: AttachmentChange[] = [];
  const changed: AttachmentChange[] = [];
  let unchanged = 0;

  for (const [path, sha256] of newChecksums) {
    const previousSha256 = oldChecksums.get(path);
    if (previousSha256 === undefined) {
      added.push({ change: 'added', path, previousSha256: null, sha256 });
    } else if (previousSha256 === sha256) {
      unchanged += 1;
    } else {
      changed.push({ change: 'changed', path, previousSha256, sha256 });
    }
  }
  for (const [path, sha256] of oldChecksums) {
    if (!newChecksums.has(path)) {
      removed.push({ change: 'removed', path, previousSha256: sha256, sha256: null });
    }
  }

  return {
    attachments: [...added.sort(byPath), ...removed.sort(byPath), ...changed.sort(byPath)],
    unchanged,
  };
}

function checksumsByPath(path: string): Map<string, string> {
  return new Map(
    listChecksums(path, { asTextList: false }).map(({ path: name, sha256 }) => [name, sha256]),
  );
}

function byPath(a: AttachmentChange, b: AttachmentChange): number {
  return a.path < b.path ? -1 : a.path > b.path ? 1 : 0;
}
