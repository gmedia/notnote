import { contentSaveKey } from './content-save-outbox.js';
import type { ContentSaveTarget } from './content-save-outbox.js';

/** Moving to the trash must feel immediate, so a hanging save does not hold it back for long. */
const FLUSH_LIMIT_MS = 4_000;

const flushers = new Map<string, () => Promise<void>>();

/** An open editor offers to store its unsent text. Returns how to withdraw the offer. */
export function registerContentFlush(
  target: ContentSaveTarget,
  flush: () => Promise<void>,
): () => void {
  const key = contentSaveKey(target);
  flushers.set(key, flush);
  return () => {
    if (flushers.get(key) === flush) flushers.delete(key);
  };
}

/**
 * The server refuses text for a page in the trash, so it is sent before the page goes there. A save
 * that fails is reported by the usual rules; it does not stop the caller.
 */
export async function flushContent(
  targets: readonly ContentSaveTarget[],
  limitMs: number = FLUSH_LIMIT_MS,
): Promise<void> {
  const running = targets.flatMap((target) => {
    const flush = flushers.get(contentSaveKey(target));
    return flush === undefined ? [] : [flush().catch(() => undefined)];
  });
  await withinFlushLimit(running, limitMs);
}

/** Waits for the saves, but not longer than the limit. */
async function withinFlushLimit(
  running: readonly Promise<void>[],
  limitMs: number = FLUSH_LIMIT_MS,
): Promise<void> {
  if (running.length === 0) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, limitMs);
  });
  await Promise.race([Promise.all(running), limit]);
  clearTimeout(timer);
}
