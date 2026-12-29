import { NotNoteError } from '@notnote/shared';

/** 1 creates containers, 2 writes content, 3 resolves references (ADR-007). */
export type ImportPass = 1 | 2 | 3;

const IMPORT_PASSES: readonly ImportPass[] = [1, 2, 3];

export interface ImportStep {
  readonly objectKey: string;
  readonly pass: ImportPass;
  readonly contentHash: string;
}

/** Records that the step for this object and pass completed with this hash. */
export interface ImportCheckpoint {
  readonly objectKey: string;
  readonly pass: ImportPass;
  readonly contentHash: string;
}

export type PendingReason = 'new' | 'changed' | 'earlier-pass';

export interface PendingImportStep {
  readonly step: ImportStep;
  readonly reason: PendingReason;
}

export interface ImportResumePlan {
  readonly pending: readonly PendingImportStep[];
  readonly completed: readonly ImportStep[];
  readonly stale: readonly ImportCheckpoint[];
}

type HashesByPass = Map<ImportPass, string>;

function indexHashes(
  entries: readonly ImportStep[],
  field: 'steps' | 'checkpoints',
): Map<string, HashesByPass> {
  const byObject = new Map<string, HashesByPass>();
  for (const [index, entry] of entries.entries()) {
    if (typeof entry.objectKey !== 'string' || entry.objectKey.trim() === '') {
      throw new NotNoteError(
        'invalid_import_object_key',
        `${field}[${index}].objectKey must be a non-blank string`,
      );
    }
    if (typeof entry.contentHash !== 'string' || entry.contentHash.trim() === '') {
      throw new NotNoteError(
        'invalid_import_content_hash',
        `${field}[${index}].contentHash must be a non-blank string`,
      );
    }
    if (!IMPORT_PASSES.includes(entry.pass)) {
      throw new NotNoteError('invalid_import_pass', `${field}[${index}].pass must be 1, 2 or 3`);
    }

    const hashes = byObject.get(entry.objectKey) ?? new Map<ImportPass, string>();
    if (hashes.has(entry.pass)) {
      throw new NotNoteError(
        'duplicate_import_step',
        `${field}[${index}] repeats an earlier object key and pass`,
      );
    }
    hashes.set(entry.pass, entry.contentHash);
    byObject.set(entry.objectKey, hashes);
  }
  return byObject;
}

function pendingReason(
  step: ImportStep,
  recordedHash: string | undefined,
  hasEarlierPending: boolean,
): PendingReason | undefined {
  if (recordedHash === undefined) {
    return 'new';
  }
  if (recordedHash !== step.contentHash) {
    return 'changed';
  }
  return hasEarlierPending ? 'earlier-pass' : undefined;
}

/**
 * Decides which import steps still have to run after an interrupted import (product-spec §4.6).
 *
 * A step is completed only if its checkpoint has the same hash and no earlier pass of the same
 * object is pending. `pending` and `completed` are ordered by pass, then by input order. `stale`
 * reports checkpoints without a matching object key and pass in `steps`, in input order.
 */
export function planImportResume(
  steps: readonly ImportStep[],
  checkpoints: readonly ImportCheckpoint[],
): ImportResumePlan {
  const desired = indexHashes(steps, 'steps');
  const recorded = indexHashes(checkpoints, 'checkpoints');

  const pending: PendingImportStep[] = [];
  const completed: ImportStep[] = [];
  const pendingObjects = new Set<string>();
  for (const pass of IMPORT_PASSES) {
    for (const step of steps) {
      if (step.pass !== pass) {
        continue;
      }
      const reason = pendingReason(
        step,
        recorded.get(step.objectKey)?.get(pass),
        pendingObjects.has(step.objectKey),
      );
      if (reason === undefined) {
        completed.push({ ...step });
      } else {
        pending.push({ step: { ...step }, reason });
        pendingObjects.add(step.objectKey);
      }
    }
  }

  const stale = checkpoints
    .filter((checkpoint) => !desired.get(checkpoint.objectKey)?.has(checkpoint.pass))
    .map((checkpoint) => ({ ...checkpoint }));

  return { pending, completed, stale };
}
