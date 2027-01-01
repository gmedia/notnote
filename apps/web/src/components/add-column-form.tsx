import { useEffect, useRef, useState } from 'react';
import type { FormEvent, ReactElement } from 'react';
import { ADD_COLUMN_TYPES, validateNewColumnDraft } from '../add-column-model.js';
import type { AddColumnType } from '../add-column-model.js';
import { formatRequestError } from '../api.js';
import type { DatabaseClient, DatabaseItemDto, DatabasePropertyDto } from '../database-client.js';

export interface AddColumnFormProps {
  readonly client: Pick<DatabaseClient, 'addProperty' | 'listDatabases'>;
  readonly dataSourceId: string;
  readonly columns: readonly DatabasePropertyDto[];
  readonly disabled: boolean;
  readonly isCurrent: () => boolean;
  readonly onDatabaseUpdated: (dataSourceId: string, database: DatabaseItemDto) => void;
  readonly onReloadRows: (dataSourceId: string) => Promise<string | null>;
  readonly onPendingChange: (pending: boolean) => void;
}

/** Mount it with a key per database, workspace and user, so no draft reaches another database. */
export function AddColumnForm({
  client,
  dataSourceId,
  columns,
  disabled,
  isCurrent,
  onDatabaseUpdated,
  onReloadRows,
  onPendingChange,
}: AddColumnFormProps): ReactElement {
  const [name, setName] = useState('');
  const [type, setType] = useState<AddColumnType>('text');
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const mountedRef = useRef(true);
  const hasTitleColumn = columns.some((column) => column.type === 'title');

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const submit = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault();
    if (disabled || pending) return;
    const draft = validateNewColumnDraft(
      name,
      type,
      columns.map((column) => column.name),
      columns.map((column) => column.type),
    );
    if (!draft.ok) {
      setError(draft.message);
      return;
    }
    setError(null);
    setPending(true);
    onPendingChange(true);
    let added = false;
    try {
      await client.addProperty(dataSourceId, { name: draft.name, type: draft.type });
      added = true;
      const fresh = (await client.listDatabases()).find(
        (database) => database.dataSourceId === dataSourceId,
      );
      if (fresh === undefined) throw new Error('Database missing after adding a column');
      onDatabaseUpdated(dataSourceId, fresh);
      if (!isCurrent()) return;
      const reloadError = await onReloadRows(dataSourceId);
      if (!isCurrent()) return;
      if (reloadError !== null) {
        setError(`Column added, but the table could not be reloaded: ${reloadError}`);
        return;
      }
      if (mountedRef.current) {
        setName('');
        setError(null);
      }
    } catch (err) {
      if (!isCurrent()) return;
      const prefix = added ? 'Column added, but the table could not be reloaded: ' : '';
      if (mountedRef.current) setError(prefix + formatRequestError(err));
    } finally {
      onPendingChange(false);
      if (mountedRef.current) setPending(false);
    }
  };

  return (
    <>
      <form
        aria-label="Add column to database"
        data-testid="add-existing-column-form"
        onSubmit={(event) => void submit(event)}
      >
        <input
          aria-label="Existing table new column name"
          data-testid="add-existing-column-name"
          type="text"
          value={name}
          readOnly={disabled || pending}
          onChange={(event) => setName(event.currentTarget.value)}
        />
        <select
          aria-label="Existing table new column type"
          data-testid="add-existing-column-type"
          value={type}
          disabled={disabled || pending}
          onChange={(event) => {
            const value = event.currentTarget.value;
            const found = ADD_COLUMN_TYPES.find((known) => known === value);
            if (found !== undefined) setType(found);
          }}
        >
          {ADD_COLUMN_TYPES.map((option) => (
            <option key={option} value={option} disabled={option === 'title' && hasTitleColumn}>
              {option}
            </option>
          ))}
        </select>
        <button
          type="submit"
          data-testid="add-existing-column-submit"
          disabled={disabled || pending}
        >
          Add column to table
        </button>
      </form>
      {error !== null ? (
        <div role="alert" data-testid="add-existing-column-error">
          {error}
        </div>
      ) : null}
    </>
  );
}
