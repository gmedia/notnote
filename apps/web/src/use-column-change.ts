import { useState } from 'react';
import type { RefObject } from 'react';
import { changeProperties, requestColumnChange } from './column-edit.js';
import type { ColumnChange, ColumnChangeClient, ColumnChangeResult } from './column-edit.js';
import type { DatabaseItemDto } from './database-client.js';

interface ColumnChangeOptions {
  readonly client: ColumnChangeClient;
  readonly dataSourceId: string;
  readonly scopeKey: string;
  readonly mountedRef: RefObject<boolean>;
  readonly scopeRef: RefObject<string>;
  /** Counts the scopes shown so far, so it tells a return to a scope from a stay in it. */
  readonly scopeEpochRef: RefObject<number>;
  readonly updateDatabase: (
    dataSourceId: string,
    update: (database: DatabaseItemDto) => DatabaseItemDto,
  ) => void;
  /** Waits for requests that still use the old name. New ones are locked already. */
  readonly beforeChange: () => Promise<void>;
  /** Puts the change into everything that the panel shows for this scope. */
  readonly onApply: (change: ColumnChange) => void;
  /** Loads the rows on screen again and returns the message of a failure. */
  readonly reloadRows: (dataSourceId: string) => Promise<string | null>;
}

export type ColumnChangeOutcome = Pick<ColumnChangeResult, 'change' | 'error'>;

/**
 * Renames and deletes columns. A change must not overlap with a request that uses column names, so
 * the panel locks those while `changing` is set, and `othersRunning` tells when one is under way.
 */
export function useColumnChange(options: ColumnChangeOptions) {
  const [scopes, setScopes] = useState<ReadonlySet<string>>(new Set());
  const [lastChange, setLastChange] = useState<ColumnChange | null>(null);
  const [viewsRunning, setViewsRunning] = useState(false);
  const [exportRunning, setExportRunning] = useState(false);

  const run = async (requested: ColumnChange): Promise<ColumnChangeOutcome> => {
    const { client, dataSourceId, scopeKey, mountedRef, scopeRef, scopeEpochRef } = options;
    const epoch = scopeEpochRef.current;
    await options.beforeChange();
    const result = await requestColumnChange(client, dataSourceId, requested);
    const { change, properties, error } = result;
    if (change === null) return result;
    options.updateDatabase(dataSourceId, (database) => ({
      ...database,
      properties: properties ?? changeProperties(database.properties, change),
    }));
    if (!mountedRef.current || scopeRef.current !== scopeKey) return result;
    options.onApply(change);
    setLastChange(change);
    // After a return to this database, its rows may have been requested before the rename.
    const isRename = change.to !== null && properties === null;
    if (isRename && scopeEpochRef.current === epoch) return result;
    const reloadError = await options.reloadRows(dataSourceId);
    if (error !== null || reloadError === null) return result;
    const done = isRename ? 'Column renamed' : 'Column deleted';
    return { change, error: `${done}, but the table could not be reloaded: ${reloadError}` };
  };

  const changeColumn = async (requested: ColumnChange): Promise<ColumnChangeOutcome> => {
    const { scopeKey } = options;
    setScopes((current) => new Set(current).add(scopeKey));
    try {
      return await run(requested);
    } finally {
      setScopes((current) => new Set([...current].filter((key) => key !== scopeKey)));
    }
  };

  return {
    changeColumn,
    lastChange,
    changing: scopes.has(options.scopeKey),
    changingAny: scopes.size > 0,
    othersRunning: viewsRunning || exportRunning,
    setViewsRunning,
    setExportRunning,
  };
}
