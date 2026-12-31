import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { createCommentClient } from './comments/client.js';
import { Inbox } from './comments/inbox.js';
import type { InboxEntry } from './comments/types.js';

export interface InboxView {
  /** `null` without a workspace. */
  readonly inbox: Inbox | null;
  readonly unread: number;
  readonly isOpen: boolean;
  readonly open: () => void;
  readonly close: () => void;
  /** Closes the inbox and marks the entry read. The caller opens its page and thread. */
  readonly choose: (entry: InboxEntry) => void;
}

/** `accessEndings` counts pages closed because access ended; their entries do not count any more. */
export function useInbox(
  workspaceId: string | null,
  subject: string,
  accessEndings: number,
): InboxView {
  const key = JSON.stringify([workspaceId, subject]);
  const inbox = useMemo(
    () =>
      workspaceId === null
        ? null
        : new Inbox({ client: createCommentClient({ workspaceId, subject }) }),
    [key],
  );
  const [openKey, setOpenKey] = useState<string | null>(null);

  useEffect(() => {
    if (inbox === null) return;
    inbox.start();
    return () => inbox.stop();
  }, [inbox]);
  const seenEndings = useRef(accessEndings);
  useEffect(() => {
    if (seenEndings.current === accessEndings) return;
    seenEndings.current = accessEndings;
    inbox?.refresh();
  }, [inbox, accessEndings]);

  const unread = useSyncExternalStore(
    (listener) => inbox?.subscribe(listener) ?? (() => {}),
    () => inbox?.getState().unread ?? 0,
    () => 0,
  );

  return {
    inbox,
    unread,
    isOpen: inbox !== null && openKey === key,
    open: () => setOpenKey(key),
    close: () => setOpenKey(null),
    choose: (entry) => {
      setOpenKey(null);
      void inbox?.markRead(entry.id);
    },
  };
}
