import { useRef } from 'react';
import type { DatabaseClient } from './database-client.js';
import type { RowHost } from './open-row-model.js';
import { openRelatedRow } from './related-row.js';

export interface OpenRelatedNavigation {
  readonly scopeKey: string;
  readonly tabId: string;
  readonly layout: unknown;
  readonly layoutType: string;
  readonly viewId: string;
  readonly viewMode: string;
  readonly rowPageId: string;
  readonly pageKey: string;
  readonly filter: unknown;
  readonly lines: unknown;
  readonly sourceKey: string;
  readonly paging: unknown;
  readonly sideRowId: string | null;
  readonly rowCount: number;
}

/** Opens a linked row only while the scope, view, filters, paging, side row and page stay the same. */
export function useOpenRelatedRow(args: {
  readonly client: Pick<DatabaseClient, 'getRow'>;
  readonly host: RowHost | undefined;
  readonly isCurrent: () => boolean;
  readonly navigation: OpenRelatedNavigation;
}): (targetDataSourceId: string, rowId: string) => Promise<string | null> {
  const epochRef = useRef(0);
  const lastKeyRef = useRef<string | null>(null);
  const navigationKey = JSON.stringify(args.navigation);
  if (lastKeyRef.current !== navigationKey) {
    lastKeyRef.current = navigationKey;
    epochRef.current += 1;
  }
  const { client, host, isCurrent } = args;
  return async (targetDataSourceId: string, rowId: string): Promise<string | null> => {
    const epoch = epochRef.current;
    const outcome = await openRelatedRow({
      client,
      host,
      targetDataSourceId,
      rowId,
      isWanted: () => isCurrent() && epochRef.current === epoch,
    });
    return outcome.status === 'failed' ? outcome.message : null;
  };
}
