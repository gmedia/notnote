import { useState } from 'react';
import type { FormEvent, ReactElement } from 'react';
import { formatRequestError } from '../api.js';
import { buildCreateDatabaseInput } from '../database-client.js';
import type { DatabaseClient, DatabaseItemDto } from '../database-client.js';

export interface CreateDatabaseFormProps {
  readonly client: Pick<DatabaseClient, 'createDatabase' | 'listDatabases'>;
  readonly disabled: boolean;
  readonly isCurrent: () => boolean;
  readonly beginErrorScope: () => number;
  readonly onCreated: (
    created: DatabaseItemDto,
    databases: readonly DatabaseItemDto[],
  ) => Promise<boolean>;
  readonly onError: (message: string, errorSeq: number) => void;
}

export function CreateDatabaseForm({
  client,
  disabled,
  isCurrent,
  beginErrorScope,
  onCreated,
  onError,
}: CreateDatabaseFormProps): ReactElement {
  const [title, setTitle] = useState('');
  const [text, setText] = useState('');
  const [number, setNumber] = useState('');
  const [checkbox, setCheckbox] = useState('');
  const [pending, setPending] = useState(false);

  const fields = [
    ['New database title', title, setTitle],
    ['Text property name', text, setText],
    ['Number property name', number, setNumber],
    ['Checkbox property name', checkbox, setCheckbox],
  ] as const;

  const submit = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault();
    if (disabled || pending) return;
    const errorSeq = beginErrorScope();
    setPending(true);
    try {
      const created = await client.createDatabase(
        buildCreateDatabaseInput(title, { text, number, checkbox }),
      );
      if (!isCurrent()) return;
      const databases = await client.listDatabases();
      if (!isCurrent()) return;
      const loaded = await onCreated(created, databases);
      if (loaded && isCurrent()) {
        setTitle('');
        setText('');
        setNumber('');
        setCheckbox('');
      }
    } catch (err) {
      if (isCurrent()) onError(formatRequestError(err), errorSeq);
    } finally {
      setPending(false);
    }
  };

  return (
    <form aria-label="Create database" onSubmit={(event) => void submit(event)}>
      {fields.map(([label, value, setter]) => (
        <input
          key={label}
          aria-label={label}
          type="text"
          value={value}
          readOnly={pending}
          onChange={(event) => setter(event.currentTarget.value)}
        />
      ))}
      <button type="submit" disabled={disabled || pending}>
        Create database
      </button>
    </form>
  );
}
