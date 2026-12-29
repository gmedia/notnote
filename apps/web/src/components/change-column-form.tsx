import { useState } from 'react';
import type { FormEvent, ReactElement } from 'react';
import { validateColumnRename } from '../column-edit.js';
import type { ColumnChange } from '../column-edit.js';
import type { DatabasePropertyDto } from '../database-client.js';
import type { ColumnChangeOutcome } from '../use-column-change.js';

export interface ChangeColumnFormProps {
  readonly columns: readonly DatabasePropertyDto[];
  readonly busy: boolean;
  readonly visible: boolean;
  readonly onChange: (change: ColumnChange) => Promise<ColumnChangeOutcome>;
}

/** Mount it with a key per database, workspace and user, so no draft or error reaches another one. */
export function ChangeColumnForm({
  columns,
  busy,
  visible,
  onChange,
}: ChangeColumnFormProps): ReactElement | null {
  const [selectedName, setSelectedName] = useState('');
  const [draft, setDraft] = useState('');
  const [confirmingName, setConfirmingName] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const column = columns.find(({ name }) => name === selectedName);
  const disabled = busy || pending || column === undefined;

  const run = async (change: ColumnChange): Promise<void> => {
    setError(null);
    setPending(true);
    const result = await onChange(change);
    setPending(false);
    setConfirmingName(null);
    setError(result.error);
    const newName = result.change?.to ?? null;
    if (result.error !== null || newName === null) return;
    setSelectedName((current) => (current === change.from ? newName : current));
    setDraft((current) => (current === draft ? '' : current));
  };

  const handleRename = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault();
    if (disabled) return;
    const checked = validateColumnRename(column.name, draft);
    if (checked.ok) void run({ from: column.name, to: checked.name });
    else setError(checked.message);
  };

  if (!visible) return null;
  return (
    <form aria-label="Change column" onSubmit={handleRename}>
      <select
        aria-label="Column to change"
        value={column?.name ?? ''}
        disabled={pending}
        onChange={(event) => {
          setSelectedName(event.currentTarget.value);
          setConfirmingName(null);
          setError(null);
        }}
      >
        <option value="">Select a column</option>
        {columns.map(({ name }) => (
          <option key={name} value={name}>
            {name}
          </option>
        ))}
      </select>
      <input
        aria-label="New column name"
        type="text"
        value={draft}
        onChange={(event) => setDraft(event.currentTarget.value)}
      />
      <button type="submit" disabled={disabled}>
        Rename column
      </button>
      <button
        type="button"
        disabled={disabled || column.type === 'title'}
        onClick={() => {
          setError(null);
          setConfirmingName(selectedName);
        }}
      >
        Delete column
      </button>
      {column !== undefined && column.name === confirmingName ? (
        <div role="region" aria-label="Confirm delete column">
          <span>
            {`Delete the column "${column.name}"? The values of this column are lost for all rows and cannot be restored.`}
          </span>
          <button
            type="button"
            disabled={disabled}
            onClick={() => void run({ from: column.name, to: null })}
          >
            Confirm delete column
          </button>
          <button type="button" disabled={pending} onClick={() => setConfirmingName(null)}>
            Cancel
          </button>
        </div>
      ) : null}
      {error !== null ? (
        <div role="alert" data-testid="change-column-error">
          {error}
        </div>
      ) : null}
    </form>
  );
}
