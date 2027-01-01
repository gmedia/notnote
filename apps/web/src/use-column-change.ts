import { useEffect, useState } from 'react';
import type { RefObject } from 'react';
import type { ApiClientIssue } from './api.js';
import { requestPropertyConfigChange } from './column-config-client.js';
import type { ColumnConfigSave } from './column-config-client.js';
import { changeProperties, requestColumnChange } from './column-edit.js';
import type { ColumnChange, ColumnChangeClient, ColumnChangeResult } from './column-edit.js';
import type { DatabaseClient, DatabaseItemDto } from './database-client.js';
import type { OptionChange } from './property-config.js';
import { updatePropertyInList } from './property-config.js';

interface ColumnChangeOptions {
  readonly client: ColumnChangeClient &
    Pick<DatabaseClient, 'updatePropertyConfig' | 'listDatabases'>;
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
  /** Puts an option rename or removal into the rows, filters and views of this scope. */
  readonly onApplyConfig: (change: OptionChange, applyRows: boolean) => void;
  /** Loads the rows on screen again and returns the message of a failure. */
  readonly reloadRows: (dataSourceId: string) => Promise<string | null>;
}

export type ColumnChangeOutcome = Pick<ColumnChangeResult, 'change' | 'error'>;

export type ColumnConfigOutcome =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly error: string;
      readonly code: string | null;
      readonly issues: readonly ApiClientIssue[];
    };

interface ScopedError {
  readonly scope: string;
  readonly message: string;
  readonly code: string | null;
}

/**
 * Renames, deletes and changes the settings of columns. A change must not overlap with a request
 * that uses column names, so the panel locks those while `changing` is set, and `othersRunning`
 * tells when one is under way.
 */
export function useColumnChange(options: ColumnChangeOptions) {
  const [scopes, setScopes] = useState<ReadonlySet<string>>(new Set());
  const [lastChange, setLastChange] = useState<ColumnChange | null>(null);
  const [lastOptionChange, setLastOptionChange] = useState<OptionChange | null>(null);
  const [errorState, setErrorState] = useState<ScopedError | null>(null);
  const [viewsRunning, setViewsRunning] = useState(false);
  const [exportRunning, setExportRunning] = useState(false);

  useEffect(() => {
    setErrorState(null);
  }, [options.scopeKey]);

  const setError = (scope: string, message: string, code: string | null): void => {
    const { mountedRef, scopeRef } = options;
    if (!mountedRef.current || scopeRef.current !== scope) return;
    setErrorState({ scope, message, code });
  };

  const runInScope = async <T>(scope: string, task: () => Promise<T>): Promise<T> => {
    setScopes((current) => new Set(current).add(scope));
    try {
      return await task();
    } finally {
      setScopes((current) => new Set([...current].filter((key) => key !== scope)));
    }
  };

  const run = async (requested: ColumnChange): Promise<ColumnChangeOutcome> => {
    const { client, dataSourceId, scopeKey, mountedRef, scopeRef, scopeEpochRef } = options;
    return runInScope(scopeKey, async () => {
      const epoch = scopeEpochRef.current;
      await options.beforeChange();
      setErrorState(null);
      const result = await requestColumnChange(client, dataSourceId, requested);
      const { change, properties, error } = result;
      if (change !== null) {
        options.updateDatabase(dataSourceId, (database) => ({
          ...database,
          properties: properties ?? changeProperties(database.properties, change),
        }));
        if (change.to !== null && properties === null) {
          const fresh = await client.listDatabases().catch(() => null);
          const updated = fresh?.find((database) => database.dataSourceId === dataSourceId);
          if (updated !== undefined && mountedRef.current && scopeRef.current === scopeKey) {
            options.updateDatabase(dataSourceId, () => updated);
          }
        }
      } else if (properties !== null) {
        options.updateDatabase(dataSourceId, (database) => ({ ...database, properties }));
      }
      if (error !== null) setError(scopeKey, error, null);
      if (change === null) return result;
      if (!mountedRef.current || scopeRef.current !== scopeKey) return result;
      options.onApply(change);
      setLastChange(change);
      // After a return to this database, its rows may have been requested before the rename.
      const isRename = change.to !== null && properties === null;
      if (isRename && scopeEpochRef.current === epoch) return result;
      const reloadError = await options.reloadRows(dataSourceId);
      if (error !== null || reloadError === null) return result;
      const done = isRename ? 'Column renamed' : 'Column deleted';
      const message = `${done}, but the table could not be reloaded: ${reloadError}`;
      setError(scopeKey, message, null);
      return { change, error: message };
    });
  };

  const changeColumn = (requested: ColumnChange): Promise<ColumnChangeOutcome> => run(requested);

  const changeConfig = async (
    propertyName: string,
    save: ColumnConfigSave,
  ): Promise<ColumnConfigOutcome> => {
    const { client, dataSourceId, scopeKey, mountedRef, scopeRef, scopeEpochRef } = options;
    return runInScope(scopeKey, async () => {
      const epoch = scopeEpochRef.current;
      await options.beforeChange();
      setErrorState(null);
      const result = await requestPropertyConfigChange(client, dataSourceId, propertyName, {
        config: save.config,
        ...(save.renames.length === 0 ? {} : { renames: save.renames }),
        ...(save.removeFromRows ? { removeFromRows: true } : {}),
      });
      if (!result.ok) {
        if (result.properties !== null) {
          options.updateDatabase(dataSourceId, (database) => ({
            ...database,
            properties: result.properties ?? database.properties,
          }));
        }
        setError(scopeKey, result.error, result.code);
        return {
          ok: false,
          error: result.error,
          code: result.code,
          issues: result.issues,
        };
      }
      options.updateDatabase(dataSourceId, (database) => ({
        ...database,
        properties: updatePropertyInList(database.properties, result.property),
      }));
      const optionChange: OptionChange = {
        propertyName,
        renames: save.renames,
        removed: save.removed,
      };
      const hasOptionChange = save.renames.length > 0 || save.removed.length > 0;
      const isFormula = typeof save.config.expression === 'string';
      if (!mountedRef.current || scopeRef.current !== scopeKey) return { ok: true };
      const isSameVisit = scopeEpochRef.current === epoch;
      if (hasOptionChange) {
        options.onApplyConfig(optionChange, isSameVisit);
        setLastOptionChange(optionChange);
      }
      if (save.removed.length > 0 || (hasOptionChange && !isSameVisit) || isFormula) {
        const reloadError = await options.reloadRows(dataSourceId);
        if (reloadError !== null) {
          const message = isFormula
            ? `Formula saved, but the table could not be reloaded: ${reloadError}`
            : `Column settings saved, but the table could not be reloaded: ${reloadError}`;
          setError(scopeKey, message, null);
        }
      }
      return { ok: true };
    });
  };

  return {
    changeColumn,
    changeConfig,
    lastChange,
    lastOptionChange,
    error: errorState?.scope === options.scopeKey ? errorState.message : null,
    errorCode: errorState?.scope === options.scopeKey ? errorState.code : null,
    clearError: () => setErrorState(null),
    changing: scopes.has(options.scopeKey),
    changingAny: scopes.size > 0,
    othersRunning: viewsRunning || exportRunning,
    setViewsRunning,
    setExportRunning,
  };
}
