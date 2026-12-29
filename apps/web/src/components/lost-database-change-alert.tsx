import { useLayoutEffect, useState } from 'react';
import type { ReactElement } from 'react';
import { databaseChanges } from '../database-changes.js';

interface LostDatabaseChangeAlertProps {
  readonly workspaceId: string;
  readonly subject: string;
  /** Changes whenever the database panel restarts in the same workspace. */
  readonly panelRestarts: number;
}

/** Shows that a change failed which the database panel started before its last restart. */
export function LostDatabaseChangeAlert({
  workspaceId,
  subject,
  panelRestarts,
}: LostDatabaseChangeAlertProps): ReactElement | null {
  const [isShown, setIsShown] = useState(false);

  // A layout effect runs in the same step that replaces the panel, so no failure falls in between.
  useLayoutEffect(() => {
    const lastIdOfOldPanel = databaseChanges.lastId;
    return databaseChanges.subscribe((failed) => {
      const isSameScope = failed.workspaceId === workspaceId && failed.subject === subject;
      if (isSameScope && failed.id <= lastIdOfOldPanel) setIsShown(true);
    });
  }, [workspaceId, subject, panelRestarts]);

  if (!isShown) return null;
  // Neither the draft nor the answer of the server is shown: access to both may have ended.
  return (
    <div role="alert" data-testid="lost-database-change-alert">
      <p>
        A database change failed while the database panel was reloading, so it may not have been
        saved. Check the table and make the change again.
      </p>
      <button type="button" onClick={() => setIsShown(false)}>
        Dismiss
      </button>
    </div>
  );
}
