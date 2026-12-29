import { useEffect, useState } from 'react';
import type { ReactElement } from 'react';
import { countSourceRows, requestRowCount, rowCountText } from '../row-count.js';
import type { RowCountClient } from '../row-count.js';
import type { RowsSource } from '../rows-source.js';

export interface RowCountStatusProps {
  readonly client: RowCountClient;
  readonly dataSourceId: string;
  readonly loaded: number;
  /** Where the rows on screen come from. A new object requests the count again. */
  readonly source: RowsSource | null;
}

/** Mount it with a key per database, workspace and user: unmounting it drops a late answer. */
export function RowCountStatus({
  client,
  dataSourceId,
  loaded,
  source,
}: RowCountStatusProps): ReactElement {
  const [counted, setCounted] = useState<{
    readonly source: RowsSource;
    readonly total: number;
  } | null>(null);

  useEffect(() => {
    if (source === null) return;
    return requestRowCount(
      () => countSourceRows(client, dataSourceId, source),
      (total) => setCounted({ source, total }),
    );
  }, [client, dataSourceId, source]);

  const total = counted !== null && counted.source === source ? counted.total : null;
  return (
    <div role="status" data-testid="db-rows-total">
      {rowCountText(loaded, total)}
    </div>
  );
}
