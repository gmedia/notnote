import { useState } from 'react';
import type { FormEvent, ReactElement } from 'react';
import { ApiClientError, formatRequestError } from '../api.js';
import { buildCreateDatabaseInput } from '../database-client.js';
import type { DatabaseClient, DatabaseItemDto } from '../database-client.js';
import { pageDisplayTitle } from '../tree-model.js';

/** The page that will contain the new database. */
export interface DatabaseParent {
  readonly id: string;
  readonly title: string;
}

export interface CreateDatabaseFormProps {
  readonly client: Pick<DatabaseClient, 'createDatabase' | 'listDatabases'>;
  readonly disabled: boolean;
  /** `null` places the database at the top level. */
  readonly parent: DatabaseParent | null;
  readonly onLeaveParent: () => void;
  readonly isCurrent: () => boolean;
  readonly beginErrorScope: () => number;
  readonly onCreated: (
    created: DatabaseItemDto,
    databases: readonly DatabaseItemDto[],
  ) => Promise<boolean>;
  readonly onError: (message: string, errorSeq: number) => void;
}

function createErrorMessage(error: unknown, parent: DatabaseParent | null): string {
  if (parent !== null && error instanceof ApiClientError) {
    if (error.code === 'invalid_parent') {
      return 'The page is no longer available. The database was not created.';
    }
    if (error.status === 403) {
      return 'You cannot add a database to this page. It needs edit access.';
    }
  }
  return formatRequestError(error);
}

export function CreateDatabaseForm({
  client,
  disabled,
  parent,
  onLeaveParent,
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
      const created = await client.createDatabase({
        ...buildCreateDatabaseInput(title, { text, number, checkbox }),
        ...(parent === null ? {} : { parentId: parent.id }),
      });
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
      if (isCurrent()) onError(createErrorMessage(err, parent), errorSeq);
    } finally {
      setPending(false);
    }
  };

  return (
    <form
      aria-label="Create database"
      data-parent-id={parent?.id}
      onSubmit={(event) => void submit(event)}
    >
      {parent !== null ? (
        <p className="nn-create-place">
          <span>New database in “{pageDisplayTitle(parent.title)}”</span>
          <button type="button" disabled={pending} onClick={onLeaveParent}>
            Use top level instead
          </button>
        </p>
      ) : null}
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
