import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { FormEvent, ReactElement } from 'react';
import { isReadOnlyColumnType } from '../add-column-model.js';
import {
  BULK_CHANGE_DONE,
  NO_SELECTION,
  bulkFailureText,
  bulkValuesFor,
  rowCountLabel,
  rowLabel,
  runBulkChange,
  withoutRows,
} from '../bulk-rows.js';
import type { BulkChangeKind, RowSelection } from '../bulk-rows.js';
import { databaseChanges } from '../database-changes.js';
import type { DatabaseClient, DatabasePropertyDto, DatabaseRowDto } from '../database-client.js';
import type { RowEditDraft } from '../row-edit-model.js';
import { RowValueInput } from './row-value-input.js';

export interface BulkRowActionsProps {
  readonly client: Pick<DatabaseClient, 'bulkUpdateRows' | 'bulkDeleteRows'>;
  readonly workspaceId: string;
  readonly subject: string;
  readonly dataSourceId: string;
  readonly columns: readonly DatabasePropertyDto[];
  readonly rows: readonly DatabaseRowDto[];
  readonly selection: RowSelection;
  /** While `false`, only a running change and its errors are shown. */
  readonly visible: boolean;
  readonly busy: boolean;
  readonly onSelect: (update: (selection: RowSelection) => RowSelection) => void;
  readonly onRunningChange: (running: boolean) => void;
  /** Resolves when no older change of a cell can overwrite this one. */
  readonly beforeChange: () => Promise<void>;
  /** Loads the rows on screen again and returns the message of a failure. */
  readonly reloadRows: () => Promise<string | null>;
}

const RUNNING_TEXT = { delete: 'Deleting rows', update: 'Changing rows' } as const;

/**
 * Mount it with a key per database, workspace and user: unmounting it sends no further request and
 * drops a late answer.
 */
export function BulkRowActions({
  client,
  workspaceId,
  subject,
  dataSourceId,
  columns,
  rows,
  selection,
  visible,
  busy,
  onSelect,
  onRunningChange,
  beforeChange,
  reloadRows,
}: BulkRowActionsProps): ReactElement {
  const [step, setStep] = useState<BulkChangeKind | null>(null);
  const [columnName, setColumnName] = useState('');
  const [draft, setDraft] = useState<RowEditDraft>('');
  const [progress, setProgress] = useState<{
    readonly kind: BulkChangeKind;
    readonly done: number;
    readonly total: number;
  } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [reloadError, setReloadError] = useState<string | null>(null);
  const runRef = useRef<AbortController | null>(null);
  const barRef = useRef<HTMLDivElement>(null);
  const restoreFocusRef = useRef(false);
  const running = progress !== null;
  const disabled = busy || running;
  const selected = rows.filter((row) => selection.has(row.id));
  const count = selected.length;
  const editable = columns.filter(
    (column) =>
      column.type !== 'title' && column.type !== 'relation' && !isReadOnlyColumnType(column.type),
  );
  const column = editable.find(({ name }) => name === columnName);

  // A layout effect is cleaned up in the same commit that shows the other database.
  useLayoutEffect(() => () => runRef.current?.abort(), []);

  useEffect(() => {
    onRunningChange(running);
    return () => onRunningChange(false);
  }, [running, onRunningChange]);

  // Otherwise the next selected row would open the old question again.
  useEffect(() => {
    if (count === 0) setStep(null);
  }, [count]);

  useEffect(() => setReloadError(null), [rows]);

  // The button that was used is gone or was disabled, so the keyboard would start at the top again.
  useLayoutEffect(() => {
    if (running || !restoreFocusRef.current) return;
    restoreFocusRef.current = false;
    const active = document.activeElement;
    if (active === null || active === document.body) barRef.current?.focus();
  }, [running, step, count]);

  const open = (next: BulkChangeKind | null): void => {
    setError(null);
    setStep(next);
    if (next === null) restoreFocusRef.current = true;
  };

  const run = async (
    kind: BulkChangeKind,
    send: (rowIds: readonly string[]) => Promise<void>,
  ): Promise<void> => {
    if (runRef.current !== null || disabled || count === 0) return;
    const { signal } = (runRef.current = new AbortController());
    const total = count;
    const rowIds = selected.map((row) => row.id);
    const report = (done: number): void => setProgress({ kind, done, total });
    setError(null);
    setReloadError(null);
    report(0);
    // A panel that restarts stops the change too, and the app then has to tell the user.
    const outcome = await databaseChanges
      .watch({ workspaceId, subject }, async () => {
        await beforeChange();
        return runBulkChange(rowIds, send, signal, report);
      })
      .catch(() => null);
    if (outcome === null || signal.aborted) return;
    const { changed, failure } = outcome;
    if (kind === 'delete' || failure !== null) onSelect((prev) => withoutRows(prev, changed));
    const reloadMessage = await reloadRows();
    if (signal.aborted) return;
    if (failure !== null) {
      const failed = selected.find((row) => row.id === failure.rowId);
      const label = failed === undefined ? failure.rowId : rowLabel(failed, columns);
      setError(bulkFailureText(kind, total, changed.length, failure, label));
    }
    if (reloadMessage !== null) {
      const done = `${rowCountLabel(changed.length)} ${BULK_CHANGE_DONE[kind]}`;
      setReloadError(`${done}, but the table could not be reloaded: ${reloadMessage}`);
    }
    if (kind === 'delete' || failure === null) setStep(null);
    restoreFocusRef.current = true;
    runRef.current = null;
    setProgress(null);
  };

  const handleUpdate = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault();
    if (disabled || column === undefined) return;
    const patch = bulkValuesFor(column, draft);
    if (!patch.ok) return setError(patch.message);
    const { values } = patch;
    void run('update', (rowIds) =>
      client.bulkUpdateRows(
        dataSourceId,
        rowIds.map((rowId) => ({ rowId, values })),
      ),
    );
  };

  const deleteStep = (
    <div role="region" aria-label="Confirm delete selected rows">
      <span>{`Delete ${rowCountLabel(count)}? This cannot be undone.`}</span>
      <button
        type="button"
        disabled={disabled}
        onClick={() => void run('delete', (rowIds) => client.bulkDeleteRows(dataSourceId, rowIds))}
      >
        {`Confirm delete ${rowCountLabel(count)}`}
      </button>
      <button type="button" disabled={running} onClick={() => open(null)}>
        Cancel
      </button>
    </div>
  );
  const updateStep = (
    <form aria-label="Set value for selected rows" onSubmit={handleUpdate}>
      <select
        aria-label="Column to set"
        value={column?.name ?? ''}
        disabled={running}
        onChange={(event) => {
          const next = editable.find(({ name }) => name === event.currentTarget.value);
          setError(null);
          setColumnName(next?.name ?? '');
          setDraft(next?.type === 'checkbox' ? false : '');
        }}
      >
        <option value="">Select a column</option>
        {editable.map(({ name }) => (
          <option key={name} value={name}>
            {name}
          </option>
        ))}
      </select>
      {column !== undefined ? (
        <RowValueInput
          key={column.name}
          column={column}
          value={draft}
          label="Value to set"
          testId="bulk-value-field"
          onChange={setDraft}
        />
      ) : null}
      {column !== undefined && column.type !== 'checkbox' ? (
        <span>An empty value removes the value.</span>
      ) : null}
      <button type="submit" disabled={disabled || column === undefined}>
        {`Set value for ${rowCountLabel(count)}`}
      </button>
      <button type="button" disabled={running} onClick={() => open(null)}>
        Cancel
      </button>
    </form>
  );

  let status = visible && count > 0 ? `${rowCountLabel(count)} selected` : '';
  if (progress !== null) {
    status = `${RUNNING_TEXT[progress.kind]}: ${progress.done} of ${progress.total}`;
  }
  return (
    <div
      ref={barRef}
      tabIndex={-1}
      role="group"
      aria-label="Selected rows"
      className={status === '' ? undefined : 'nn-bulk-bar'}
    >
      <div role="status" data-testid="bulk-status">
        {status}
      </div>
      {visible && count > 0 ? (
        <>
          <button type="button" disabled={disabled} onClick={() => open('delete')}>
            Delete selected rows
          </button>
          <button
            type="button"
            disabled={disabled || editable.length === 0}
            onClick={() => open('update')}
          >
            Set value for selected rows
          </button>
          <button
            type="button"
            disabled={running}
            onClick={() => {
              open(null);
              onSelect(() => NO_SELECTION);
            }}
          >
            Clear selection
          </button>
          {step === 'delete' ? deleteStep : null}
          {step === 'update' ? updateStep : null}
        </>
      ) : null}
      {error !== null ? (
        <div role="alert" data-testid="bulk-error">
          {error}
        </div>
      ) : null}
      {reloadError !== null ? (
        <div role="alert" data-testid="bulk-reload-error">
          {reloadError}
        </div>
      ) : null}
    </div>
  );
}
