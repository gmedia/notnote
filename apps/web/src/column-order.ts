import { ApiClientError, formatRequestError } from './api.js';
import type { DatabaseClient, DatabasePropertyDto } from './database-client.js';

export type ColumnMoveDirection = 'left' | 'right';
export type ColumnMoveClient = Pick<DatabaseClient, 'reorderProperties' | 'listDatabases'>;

export interface ColumnMoveResult {
  /** The columns to show from now on, or null when the current ones stay. */
  readonly properties: readonly DatabasePropertyDto[] | null;
  readonly error: string | null;
}

/** Returns all names in the new order, or null when the column cannot move that way. */
export function moveColumnName(
  names: readonly string[],
  name: string,
  direction: ColumnMoveDirection,
): readonly string[] | null {
  const from = names.indexOf(name);
  const to = direction === 'left' ? from - 1 : from + 1;
  const neighbor = names[to];
  if (from === -1 || neighbor === undefined) return null;
  const next = [...names];
  next[from] = neighbor;
  next[to] = name;
  return next;
}

/** `failure` says what did not happen, for example `Column not moved`. */
export async function reloadColumns(
  client: Pick<DatabaseClient, 'listDatabases'>,
  dataSourceId: string,
  failure: string,
  reason: string,
): Promise<ColumnMoveResult> {
  const error = `${failure}: ${reason}`;
  try {
    const databases = await client.listDatabases();
    const fresh = databases.find((d) => d.dataSourceId === dataSourceId);
    if (fresh === undefined) {
      return { properties: null, error: `${failure}: the database no longer exists` };
    }
    return {
      properties: fresh.properties,
      error: `${error}. The columns were loaded again, so you can try again.`,
    };
  } catch (reloadErr) {
    return {
      properties: null,
      error: `${error}. The columns could not be loaded again: ${formatRequestError(reloadErr)}`,
    };
  }
}

/** A 400 means that the names are outdated, so the columns are loaded again for the next try. */
export async function requestColumnOrder(
  client: ColumnMoveClient,
  dataSourceId: string,
  names: readonly string[],
): Promise<ColumnMoveResult> {
  try {
    return { properties: await client.reorderProperties(dataSourceId, names), error: null };
  } catch (err) {
    const failure = 'Column not moved';
    const reason = formatRequestError(err);
    if (!(err instanceof ApiClientError) || err.status !== 400) {
      return { properties: null, error: `${failure}: ${reason}` };
    }
    return reloadColumns(client, dataSourceId, failure, reason);
  }
}
