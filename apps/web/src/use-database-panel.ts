import { useMemo, useRef } from 'react';
import type { DatabaseClient, DatabaseItemDto, DatabasePropertyDto } from './database-client.js';
import { filterOperatorsFor } from './filter-operators.js';
import { sortLineColumns } from './view-lines.js';

export function usePanelViewOptions(columns: readonly DatabasePropertyDto[]): {
  readonly filterOps: ReadonlyMap<string, readonly string[]>;
  readonly sortProps: readonly string[];
} {
  return useMemo(
    () => ({
      filterOps: new Map(
        columns.flatMap((property) => {
          const ops = filterOperatorsFor(property.type);
          return ops.length === 0 ? [] : [[property.name, ops] as const];
        }),
      ),
      sortProps: sortLineColumns(columns),
    }),
    [columns],
  );
}

export function useRenameDatabase(
  client: Pick<DatabaseClient, 'renameDatabase'>,
  updateDatabase: (
    dataSourceId: string,
    update: (database: DatabaseItemDto) => DatabaseItemDto,
  ) => void,
): (databaseId: string, title: string) => Promise<void> {
  const queueRef = useRef(new Map<string, Promise<DatabaseItemDto>>());
  return async (databaseId, title) => {
    const send = (): Promise<DatabaseItemDto> => client.renameDatabase(databaseId, title);
    const previous = queueRef.current.get(databaseId);
    const request = previous === undefined ? send() : previous.then(send, send);
    queueRef.current.set(databaseId, request);
    const renamed = await request;
    updateDatabase(renamed.dataSourceId, (d) => ({ ...d, title: renamed.title }));
  };
}
