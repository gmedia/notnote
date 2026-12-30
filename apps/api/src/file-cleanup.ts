import { withWorkspaceTransaction } from '@notnote/db-engine';
import type { Pool } from 'pg';
import { storageKey } from './page-files.js';
import type { ObjectStorage } from './s3-storage.js';

/** Only names the workspaces with work. Everything else runs with row-level security. */
export const WORKSPACES_TO_CLEAN_SQL =
  "SELECT workspace_id FROM file_deletions WHERE run_after <= now() UNION SELECT workspace_id FROM files WHERE state = 'uploading' AND created_at < now() - interval '1 hour'";
/** The process that ran these uploads ended before them. The trigger queues their objects. */
export const DELETE_ABANDONED_UPLOADS_SQL =
  "DELETE FROM files WHERE workspace_id = $1 AND state = 'uploading' AND created_at < now() - interval '1 hour'";
export const DUE_DELETIONS_SQL =
  'SELECT file_id FROM file_deletions WHERE workspace_id = $1 AND run_after <= now() ORDER BY run_after, file_id LIMIT 100';
export const FINISH_DELETIONS_SQL =
  'DELETE FROM file_deletions WHERE workspace_id = $1 AND file_id = ANY($2::uuid[])';
/** An object that cannot be deleted must not hold up the others. */
export const POSTPONE_DELETIONS_SQL =
  "UPDATE file_deletions SET run_after = now() + interval '10 minutes' WHERE workspace_id = $1 AND file_id = ANY($2::uuid[])";

export interface FileCleanupOptions {
  readonly pool: Pool;
  readonly adminPool: Pool;
  readonly storage: ObjectStorage;
  readonly onError: (error: unknown) => void;
}

/**
 * Deletes the objects of files that are gone, and uploads that never ended. An entry leaves the
 * queue only after its object is deleted, and deleting twice changes nothing. So a crash at any
 * point only means that the next run does the same again, and two servers can run it at once.
 */
export async function cleanUpFiles(
  { pool, adminPool, storage, onError }: FileCleanupOptions,
  signal?: AbortSignal,
): Promise<void> {
  const isStopped = (): boolean => signal?.aborted === true;
  const { rows: workspaces } = await adminPool.query<{ workspace_id: string }>(
    WORKSPACES_TO_CLEAN_SQL,
  );
  for (const { workspace_id: ws } of workspaces) {
    await withWorkspaceTransaction(pool, ws, (client) =>
      client.query(DELETE_ABANDONED_UPLOADS_SQL, [ws]),
    );
    for (;;) {
      const due = await withWorkspaceTransaction(pool, ws, (client) =>
        client.query<{ file_id: string }>(DUE_DELETIONS_SQL, [ws]),
      );
      if (due.rows.length === 0) break;
      const done: string[] = [];
      const failed: string[] = [];
      for (const { file_id: fileId } of due.rows) {
        if (isStopped()) break;
        try {
          await storage.delete(storageKey(ws, fileId), signal);
          done.push(fileId);
        } catch (error) {
          if (isStopped()) break;
          failed.push(fileId);
          onError(error);
        }
      }
      await withWorkspaceTransaction(pool, ws, async (client) => {
        await client.query(FINISH_DELETIONS_SQL, [ws, done]);
        await client.query(POSTPONE_DELETIONS_SQL, [ws, failed]);
      });
      // The storage is down, so the rest waits for the next run.
      if (isStopped() || done.length === 0) return;
    }
  }
}

/** Runs the clean-up now and then again and again. Returns how to stop it. */
export function startFileCleanup(
  options: FileCleanupOptions,
  intervalMs: number,
): () => Promise<void> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const run = async (): Promise<void> => {
    try {
      await cleanUpFiles(options, controller.signal);
    } catch (error) {
      if (!controller.signal.aborted) options.onError(error);
    }
    if (controller.signal.aborted) return;
    timer = setTimeout(() => {
      running = run();
    }, intervalMs);
  };
  let running = run();
  return async () => {
    controller.abort();
    clearTimeout(timer);
    await running;
  };
}
