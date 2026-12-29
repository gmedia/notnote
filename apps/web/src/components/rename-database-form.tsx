import { useState } from 'react';
import type { FormEvent, ReactElement } from 'react';
import { formatRequestError } from '../api.js';

export interface RenameDatabaseFormProps {
  readonly title: string;
  readonly onRename: (title: string) => Promise<void>;
}

export function RenameDatabaseForm({ title, onRename }: RenameDatabaseFormProps): ReactElement {
  const [draft, setDraft] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const value = draft ?? title;

  const handleSubmit = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault();
    if (pending) return;
    const nextTitle = value.trim();
    if (nextTitle === '') {
      setError('Database title must not be empty');
      return;
    }
    setError(null);
    setPending(true);
    try {
      await onRename(nextTitle);
      setDraft((current) => (current === draft ? null : current));
    } catch (err) {
      setError(formatRequestError(err));
    } finally {
      setPending(false);
    }
  };

  return (
    <form aria-label="Rename database" onSubmit={(event) => void handleSubmit(event)}>
      <input
        aria-label="Database title"
        type="text"
        value={value}
        onChange={(event) => setDraft(event.currentTarget.value)}
      />
      <button type="submit" disabled={pending}>
        Rename database
      </button>
      {error !== null ? (
        <div role="alert" data-testid="rename-database-error">
          {error}
        </div>
      ) : null}
    </form>
  );
}
