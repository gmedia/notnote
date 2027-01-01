import { useEffect } from 'react';
import type { ReactElement, RefObject } from 'react';
import type { RowHost } from '../open-row-model.js';
import type { DatabaseParent } from './create-database-form.js';
import { DatabasePanel } from './database-panel.js';

export interface DatabaseRequest {
  readonly scope: string;
  readonly dataSourceId: string;
  /** The page that will contain the new database, when `dataSourceId` is empty. */
  readonly parent?: DatabaseParent;
}

export interface DatabaseViewProps {
  readonly rootRef: RefObject<HTMLDivElement | null>;
  readonly isHidden: boolean;
  /** `null` without a workspace. */
  readonly panel: {
    readonly scope: string;
    readonly workspaceId: string;
    readonly subject: string;
  } | null;
  readonly request: DatabaseRequest | null;
  readonly rowHost: RowHost;
  readonly pageKey: string;
}

/**
 * The panel stays mounted while a page is shown: it keeps its drafts and reports its own failures.
 */
export function DatabaseView(props: DatabaseViewProps): ReactElement {
  const { rootRef, panel, request } = props;
  const openRequest = request !== null && request.scope === panel?.scope ? request : undefined;

  useEffect(() => {
    if (openRequest?.dataSourceId !== '') return;
    const frame = requestAnimationFrame(() => {
      rootRef.current
        ?.querySelector<HTMLInputElement>('input[aria-label="New database title"]')
        ?.focus();
    });
    return () => cancelAnimationFrame(frame);
  }, [openRequest]);

  return (
    <div ref={rootRef} className="nn-database" hidden={props.isHidden}>
      {panel !== null ? (
        <DatabasePanel
          key={panel.scope}
          workspaceId={panel.workspaceId}
          subject={panel.subject}
          rowHost={props.rowHost}
          pageKey={props.pageKey}
          {...(openRequest === undefined ? {} : { openRequest })}
        />
      ) : null}
    </div>
  );
}
