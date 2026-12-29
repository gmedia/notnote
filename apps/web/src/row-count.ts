import type { DatabaseClient } from './database-client.js';
import type { RowsSource } from './rows-source.js';
import { controlsToViewConfig } from './saved-view-model.js';
import { scheduleTimeout } from './schedule.js';
import type { Schedule } from './schedule.js';

export const ROW_COUNT_DELAY_MS = 300;

export type RowCountClient = Pick<DatabaseClient, 'countRows' | 'countViewRows'>;

const NO_CONTROLS = { filterProp: '', op: 'eq', value: '', sortProp: '', order: 'asc' } as const;

export function rowCountText(loaded: number, total: number | null): string {
  const shown = loaded.toLocaleString('en-US');
  if (total !== null && total > loaded) {
    return `Showing ${shown} of ${total.toLocaleString('en-US')} rows`;
  }
  return loaded === 1 ? '1 row' : `${shown} rows`;
}

/** Counts with the filters that the rows of `source` were loaded with. */
export function countSourceRows(
  client: RowCountClient,
  dataSourceId: string,
  { params, view, query }: RowsSource,
): Promise<number> {
  if (view !== undefined) return client.countViewRows(dataSourceId, view.id);
  const { filters } = query ?? controlsToViewConfig({ ...NO_CONTROLS, ...params });
  return client.countRows(dataSourceId, filters);
}

/**
 * Counts after a pause, so a request that is cancelled in time is never sent. The returned function
 * cancels it; a later answer is dropped. After a failure the total just stays unknown.
 */
export function requestRowCount(
  count: () => Promise<number>,
  onCount: (total: number) => void,
  schedule: Schedule = scheduleTimeout,
): () => void {
  let cancelled = false;
  const cancelTimer = schedule(() => {
    count().then(
      (total) => {
        if (!cancelled) onCount(total);
      },
      () => undefined,
    );
  }, ROW_COUNT_DELAY_MS);
  return () => {
    cancelled = true;
    cancelTimer();
  };
}
