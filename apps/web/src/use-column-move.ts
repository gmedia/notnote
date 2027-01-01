import { useEffect, useRef, useState } from 'react';
import type { RefObject } from 'react';
import { moveColumnName, requestColumnOrder } from './column-order.js';
import type { ColumnMoveClient, ColumnMoveDirection } from './column-order.js';
import type { DatabaseItemDto, DatabasePropertyDto } from './database-client.js';

interface ColumnMoveOptions {
  readonly client: ColumnMoveClient;
  readonly dataSourceId: string;
  readonly scopeKey: string;
  readonly columns: readonly DatabasePropertyDto[];
  readonly disabled: boolean;
  readonly mountedRef: RefObject<boolean>;
  readonly scopeRef: RefObject<string>;
  readonly updateDatabase: (
    dataSourceId: string,
    update: (database: DatabaseItemDto) => DatabaseItemDto,
  ) => void;
  readonly onMoved: () => void;
}

export function useColumnMove(options: ColumnMoveOptions) {
  const [scopes, setScopes] = useState<ReadonlySet<string>>(new Set());
  const [errorState, setErrorState] = useState<{ scope: string; message: string } | null>(null);
  const scopesRef = useRef<ReadonlySet<string>>(new Set());
  scopesRef.current = scopes;

  useEffect(() => {
    setErrorState(null);
  }, [options.scopeKey]);

  const moveColumn = async (name: string, direction: ColumnMoveDirection): Promise<void> => {
    const { client, dataSourceId, scopeKey, columns, disabled, mountedRef, scopeRef } = options;
    if (dataSourceId === '' || disabled || scopesRef.current.has(scopeKey)) return;
    const names = moveColumnName(
      columns.map((column) => column.name),
      name,
      direction,
    );
    if (names === null) return;
    setErrorState(null);
    setScopes((current) => new Set(current).add(scopeKey));
    scopesRef.current = new Set([...scopesRef.current, scopeKey]);
    try {
      const { properties, error } = await requestColumnOrder(client, dataSourceId, names);
      if (!mountedRef.current || scopeRef.current !== scopeKey) return;
      if (properties !== null) {
        options.updateDatabase(dataSourceId, (database) => ({ ...database, properties }));
        options.onMoved();
      }
      if (error !== null) setErrorState({ scope: scopeKey, message: error });
    } finally {
      setScopes((current) => new Set([...current].filter((key) => key !== scopeKey)));
      scopesRef.current = new Set([...scopesRef.current].filter((key) => key !== scopeKey));
    }
  };

  return {
    moveColumn: (name: string, direction: ColumnMoveDirection) => void moveColumn(name, direction),
    moving: scopes.has(options.scopeKey),
    error: errorState?.scope === options.scopeKey ? errorState.message : null,
  };
}
