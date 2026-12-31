import type { ReactElement } from 'react';
import type { ShellState } from '../shell-state.js';
import { FailedUploadsAlert } from './failed-uploads-alert.js';

export function ShellAlerts(props: {
  readonly state: ShellState;
  /** A workspace dialog shows the error itself while it is open. */
  readonly isErrorInDialog: boolean;
}): ReactElement {
  const { state } = props;
  return (
    <>
      <FailedUploadsAlert subject={state.subject} />
      {state.mutationError !== null && !props.isErrorInDialog ? (
        <div role="alert" data-state="mutation-error" className="nn-alert">
          {state.mutationError}
        </div>
      ) : null}
      {state.accessEndedNotice ? (
        <div role="alert" data-state="page-access-ended" className="nn-alert">
          The page you had open was closed. It was moved to the trash or deleted, or you no longer
          have access to it.
        </div>
      ) : null}
    </>
  );
}
