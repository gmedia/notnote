import { useMemo, useRef } from 'react';
import type { RefObject } from 'react';
import { CellSaves } from './cell-saves.js';
import type {
  DatabaseClient,
  DatabaseItemDto,
  DatabaseRowDto,
  RowValues,
} from './database-client.js';
import { saveRowWithOptionColors } from './option-color-sync.js';
import { updatePropertyInList } from './property-config.js';

interface DatabaseCellSavesOptions {
  readonly api: Pick<DatabaseClient, 'updateRow' | 'listDatabases' | 'updatePropertyConfig'>;
  readonly databasesRef: RefObject<readonly DatabaseItemDto[]>;
  readonly updateDatabaseRef: RefObject<
    (dataSourceId: string, update: (database: DatabaseItemDto) => DatabaseItemDto) => void
  >;
  readonly onColorError: (dataSourceId: string, message: string) => void;
}

export function useDatabaseCellSaves(options: DatabaseCellSavesOptions): CellSaves {
  const { api, databasesRef, updateDatabaseRef, onColorError } = options;
  const saveRowRef = useRef<
    (dsId: string, rowId: string, values: RowValues) => Promise<DatabaseRowDto>
  >(() => Promise.reject(new Error('The database panel is not ready')));
  const saves = useMemo(
    () =>
      new CellSaves(
        (dsId, rowId, values) => saveRowRef.current(dsId, rowId, values),
        (dsId, column) => {
          const database = databasesRef.current.find((item) => item.dataSourceId === dsId);
          const property = database?.properties.find((item) => item.name === column);
          return property?.type === 'rollup' || property?.type === 'formula';
        },
      ),
    [api, databasesRef],
  );
  saveRowRef.current = async (dsId, rowId, values) => {
    const database = databasesRef.current.find((item) => item.dataSourceId === dsId);
    return saveRowWithOptionColors({
      client: api,
      dataSourceId: dsId,
      rowId,
      values,
      properties: database?.properties ?? [],
      onPropertyUpdated: (property) => {
        updateDatabaseRef.current(dsId, (current) => ({
          ...current,
          properties: updatePropertyInList(current.properties, property),
        }));
      },
      onColorError: (message) => onColorError(dsId, message),
    });
  };
  return saves;
}
