import { useLayoutEffect, useRef, useState } from 'react';
import type { ReactElement } from 'react';
import { databaseChanges } from '../database-changes.js';

interface LostDatabaseChangeAlertProps {
  /** Changes whenever the database panel restarts, also for another workspace or user. */
  readonly panelKey: string;
}

/** Shows that a change failed which the database panel started before its last restart. */
export function LostDatabaseChangeAlert({
  panelKey,
}: LostDatabaseChangeAlertProps): ReactElement | null {
  const [isShown, setIsShown] = useState(false);

  const lastIdOfOldPanel = useRef(0);

  // It stays subscribed during a restart, because the old panel reports lost text while it closes.
  useLayoutEffect(
    () =>
      databaseChanges.subscribe((failed) => {
        if (failed.id <= lastIdOfOldPanel.current) setIsShown(true);
      }),
    [],
  );

  // A layout effect runs in the same step that replaces the panel, so no failure falls in between.
  useLayoutEffect(() => {
    lastIdOfOldPanel.current = databaseChanges.lastId;
  }, [panelKey]);

  if (!isShown) return null;
  // Neither the draft nor the answer of the server is shown: access to both may have ended.
  return (
    <div role="alert" data-testid="lost-database-change-alert">
      <p>
        A database change failed while the database panel was reloading, or the panel was closed
        during an edit, so it may not have been saved. Check the table and make the change again.
      </p>
      <button type="button" onClick={() => setIsShown(false)}>
        Dismiss
      </button>
    </div>
  );
}
