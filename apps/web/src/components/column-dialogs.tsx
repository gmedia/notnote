import { useEffect, useRef, useState } from 'react';
import type { FormEvent, ReactElement } from 'react';
import type { ApiClientIssue } from '../api.js';
import type { ColumnConfigSave } from '../column-config-client.js';
import { validateColumnRename } from '../column-edit.js';
import { formulaConfigOf } from '../computed-values.js';
import type { ColumnChangeOutcome, ColumnConfigOutcome } from '../use-column-change.js';
import type { DatabasePropertyDto, DatabaseRowDto } from '../database-client.js';
import {
  NUMBER_FORMAT_LABELS,
  NUMBER_FORMATS,
  OPTION_COLORS,
  OPTION_COLOR_LABELS,
  draftItemsFromProperty,
  hiddenUsageRemovalMessage,
  isNumberFormat,
  isOptionColor,
  isOptionType,
  moveOptionDraftItem,
  nextOptionColor,
  optionNameProblem,
  optionUsageCounts,
  planOptionsChange,
  propertyOptions,
  usedRemovalMessage,
} from '../property-config.js';
import type {
  NumberFormat,
  OptionColor,
  OptionDraftItem,
  OptionsPlan,
} from '../property-config.js';
import { Icon } from './icons.js';
import { FormulaEditor } from './formula-editor.js';
import { Modal } from './modal.js';

export type ColumnDialogState =
  | { readonly kind: 'rename'; readonly columnName: string }
  | { readonly kind: 'settings'; readonly columnName: string }
  | { readonly kind: 'delete'; readonly columnName: string };

export interface ColumnDialogsProps {
  readonly dialog: ColumnDialogState | null;
  readonly columns: readonly DatabasePropertyDto[];
  readonly rows: readonly DatabaseRowDto[];
  readonly busy: boolean;
  readonly error: string | null;
  readonly onClose: () => void;
  readonly onClearError: () => void;
  readonly onRename: (from: string, to: string) => Promise<ColumnChangeOutcome>;
  readonly onDelete: (name: string) => Promise<ColumnChangeOutcome>;
  readonly onSaveConfig: (
    columnName: string,
    save: ColumnConfigSave,
  ) => Promise<ColumnConfigOutcome>;
  readonly onFormulaSaved?: ((columnName: string) => void) | undefined;
}

function ErrorAlert({ message }: { readonly message: string | null }): ReactElement | null {
  if (message === null) return null;
  return (
    <div role="alert" data-testid="change-column-error">
      {message}
    </div>
  );
}

interface RenameColumnDialogProps {
  readonly columnName: string;
  readonly busy: boolean;
  readonly error: string | null;
  readonly onClose: () => void;
  readonly onClearError: () => void;
  readonly onRename: (from: string, to: string) => Promise<ColumnChangeOutcome>;
}

function RenameColumnDialog({
  columnName,
  busy,
  error,
  onClose,
  onClearError,
  onRename,
}: RenameColumnDialogProps): ReactElement {
  const [draft, setDraft] = useState(columnName);
  const [localError, setLocalError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const mountedRef = useRef(true);
  const disabled = busy || pending;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const submit = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault();
    if (disabled) return;
    const checked = validateColumnRename(columnName, draft);
    if (!checked.ok) {
      setLocalError(checked.message);
      return;
    }
    setLocalError(null);
    onClearError();
    setPending(true);
    const outcome = await onRename(columnName, checked.name);
    if (!mountedRef.current) return;
    setPending(false);
    if (outcome.change !== null && outcome.error === null) onClose();
  };

  return (
    <Modal isOpen onClose={onClose} label="Rename column">
      <form className="nn-dialog-form" aria-label="Rename column" onSubmit={(e) => void submit(e)}>
        <h2>Rename column</h2>
        <div className="nn-field">
          <label htmlFor="nn-rename-column">New column name</label>
          <input
            id="nn-rename-column"
            aria-label="New column name"
            data-autofocus
            type="text"
            value={draft}
            readOnly={disabled}
            onChange={(event) => {
              setDraft(event.currentTarget.value);
              setLocalError(null);
            }}
          />
        </div>
        <ErrorAlert message={localError ?? error} />
        <div className="nn-dialog-actions">
          <button type="button" className="nn-button" onClick={onClose}>
            Cancel
          </button>
          <button type="submit" className="nn-button nn-button-primary" disabled={disabled}>
            Rename column
          </button>
        </div>
      </form>
    </Modal>
  );
}

interface DeleteColumnDialogProps {
  readonly columnName: string;
  readonly busy: boolean;
  readonly error: string | null;
  readonly onClose: () => void;
  readonly onClearError: () => void;
  readonly onDelete: (name: string) => Promise<ColumnChangeOutcome>;
}

function DeleteColumnDialog({
  columnName,
  busy,
  error,
  onClose,
  onClearError,
  onDelete,
}: DeleteColumnDialogProps): ReactElement {
  const [localError, setLocalError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const mountedRef = useRef(true);
  const disabled = busy || pending;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const confirm = async (): Promise<void> => {
    if (disabled) return;
    setLocalError(null);
    onClearError();
    setPending(true);
    const outcome = await onDelete(columnName);
    if (!mountedRef.current) return;
    setPending(false);
    if (outcome.change !== null && outcome.error === null) onClose();
  };

  return (
    <Modal isOpen onClose={onClose} role="alertdialog" label="Delete column">
      <h2>Delete column “{columnName}”?</h2>
      <p>{`Delete the column "${columnName}"? The values of this column are lost for all rows and cannot be restored.`}</p>
      <ErrorAlert message={localError ?? error} />
      <div className="nn-dialog-actions">
        <button type="button" className="nn-button" data-autofocus onClick={onClose}>
          Cancel
        </button>
        <button
          type="button"
          className="nn-button nn-button-destructive"
          data-testid="confirm-delete-column"
          disabled={disabled}
          onClick={() => void confirm()}
        >
          Confirm delete column
        </button>
      </div>
    </Modal>
  );
}

type SettingsConfirm =
  | { readonly kind: 'remove'; readonly item: OptionDraftItem; readonly message: string }
  | { readonly kind: 'hidden-save'; readonly plan: OptionsPlan; readonly message: string };

interface ColumnSettingsDialogProps {
  readonly column: DatabasePropertyDto | undefined;
  readonly columnName: string;
  readonly columns: readonly DatabasePropertyDto[];
  readonly rows: readonly DatabaseRowDto[];
  readonly busy: boolean;
  readonly error: string | null;
  readonly onClose: () => void;
  readonly onClearError: () => void;
  readonly onSaveConfig: (
    columnName: string,
    save: ColumnConfigSave,
  ) => Promise<ColumnConfigOutcome>;
  readonly onFormulaSaved?: ((columnName: string) => void) | undefined;
}

function ColumnSettingsDialog({
  column,
  columnName,
  columns,
  rows,
  busy,
  error,
  onClose,
  onClearError,
  onSaveConfig,
  onFormulaSaved,
}: ColumnSettingsDialogProps): ReactElement {
  if (column === undefined) {
    return (
      <Modal isOpen onClose={onClose} label="Column settings">
        <h2>Settings for {columnName}</h2>
        <p role="alert">The column no longer exists.</p>
        <div className="nn-dialog-actions">
          <button type="button" className="nn-button" data-autofocus onClick={onClose}>
            Close
          </button>
        </div>
      </Modal>
    );
  }
  return (
    <ColumnSettingsContent
      key={column.name}
      column={column}
      columns={columns}
      rows={rows}
      busy={busy}
      error={error}
      onClose={onClose}
      onClearError={onClearError}
      onSaveConfig={onSaveConfig}
      onFormulaSaved={onFormulaSaved}
    />
  );
}

interface ColumnSettingsContentProps {
  readonly column: DatabasePropertyDto;
  readonly columns: readonly DatabasePropertyDto[];
  readonly rows: readonly DatabaseRowDto[];
  readonly busy: boolean;
  readonly error: string | null;
  readonly onClose: () => void;
  readonly onClearError: () => void;
  readonly onSaveConfig: (
    columnName: string,
    save: ColumnConfigSave,
  ) => Promise<ColumnConfigOutcome>;
  readonly onFormulaSaved?: ((columnName: string) => void) | undefined;
}

function ColumnSettingsContent({
  column,
  columns,
  rows,
  busy,
  error,
  onClose,
  onClearError,
  onSaveConfig,
  onFormulaSaved,
}: ColumnSettingsContentProps): ReactElement {
  const isOptions = isOptionType(column.type);
  const isNumber = column.type === 'number';
  const isFormula = column.type === 'formula';
  const originalOptions = propertyOptions(column);
  const [items, setItems] = useState<readonly OptionDraftItem[]>(() =>
    draftItemsFromProperty(column),
  );
  const [format, setFormat] = useState<NumberFormat>(() => {
    const stored = column.config?.format;
    return isNumberFormat(stored) ? stored : 'plain';
  });
  const [formulaExpression, setFormulaExpression] = useState(
    () => formulaConfigOf(column.config)?.expression ?? '',
  );
  const [formulaIssues, setFormulaIssues] = useState<readonly ApiClientIssue[]>([]);
  const [newName, setNewName] = useState('');
  const [newColor, setNewColor] = useState<OptionColor>(() => nextOptionColor(originalOptions));
  const [confirmedUsed, setConfirmedUsed] = useState<ReadonlySet<string>>(new Set());
  const [confirm, setConfirm] = useState<SettingsConfirm | null>(null);
  const [localError, setLocalError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const nextKeyRef = useRef(0);
  const mountedRef = useRef(true);
  const disabled = busy || pending;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const addOption = (): void => {
    if (disabled) return;
    const name = newName.trim();
    const problem = optionNameProblem(name);
    if (problem !== null) {
      setLocalError(`New option name ${problem}`);
      return;
    }
    if (items.some((item) => item.name === name)) {
      setLocalError(`Option "${name}" already exists`);
      return;
    }
    const item: OptionDraftItem = {
      key: `new:${nextKeyRef.current}`,
      originalName: null,
      name,
      color: newColor,
    };
    nextKeyRef.current += 1;
    const nextItems = [...items, item];
    setItems(nextItems);
    setNewName('');
    setNewColor(nextOptionColor(nextItems));
    setLocalError(null);
  };

  const removeItem = (item: OptionDraftItem): void => {
    if (disabled) return;
    if (item.originalName === null) {
      setItems((current) => current.filter((entry) => entry.key !== item.key));
      setLocalError(null);
      return;
    }
    const counts = optionUsageCounts(rows, column.name, [item.originalName]);
    const used = counts.get(item.originalName) ?? 0;
    if (used > 0) {
      setConfirm({
        kind: 'remove',
        item,
        message: usedRemovalMessage([item.originalName], counts),
      });
      setLocalError(null);
      return;
    }
    setItems((current) => current.filter((entry) => entry.key !== item.key));
    setLocalError(null);
  };

  const confirmRemoval = (): void => {
    if (confirm === null || disabled) return;
    if (confirm.kind === 'remove') {
      const original = confirm.item.originalName;
      setItems((current) => current.filter((entry) => entry.key !== confirm.item.key));
      if (original !== null) {
        setConfirmedUsed((current) => new Set(current).add(original));
      }
      setConfirm(null);
      return;
    }
    setConfirm(null);
    void performSave(confirm.plan, true);
  };

  const performSave = async (plan: OptionsPlan, removeFromRows: boolean): Promise<void> => {
    onClearError();
    setLocalError(null);
    setPending(true);
    const outcome = await onSaveConfig(column.name, {
      config: plan.config,
      renames: plan.renames,
      removed: plan.removed,
      removeFromRows,
    });
    if (!mountedRef.current) return;
    setPending(false);
    if (outcome.ok) {
      onClose();
      return;
    }
    if (outcome.code === 'option_in_use' && !removeFromRows && plan.removed.length > 0) {
      setConfirm({
        kind: 'hidden-save',
        plan,
        message: hiddenUsageRemovalMessage(plan.removed),
      });
      return;
    }
    setLocalError(outcome.error);
  };

  const save = (): void => {
    if (disabled) return;
    if (isNumber) {
      void performNumberSave();
      return;
    }
    if (isFormula) {
      void performFormulaSave();
      return;
    }
    const planned = planOptionsChange(originalOptions, items);
    if (!planned.ok) {
      setLocalError(planned.message);
      return;
    }
    const { plan } = planned;
    if (plan.removed.length === 0) {
      void performSave(plan, false);
      return;
    }
    const counts = optionUsageCounts(rows, column.name, plan.removed);
    const unconfirmedUsed = plan.removed.filter(
      (name) => (counts.get(name) ?? 0) > 0 && !confirmedUsed.has(name),
    );
    if (unconfirmedUsed.length > 0) {
      setConfirm({
        kind: 'hidden-save',
        plan,
        message: usedRemovalMessage(unconfirmedUsed, counts),
      });
      return;
    }
    const removeFromRows = plan.removed.some((name) => confirmedUsed.has(name));
    void performSave(plan, removeFromRows);
  };

  const performNumberSave = async (): Promise<void> => {
    onClearError();
    setLocalError(null);
    setPending(true);
    const outcome = await onSaveConfig(column.name, {
      config: { format },
      renames: [],
      removed: [],
      removeFromRows: false,
    });
    if (!mountedRef.current) return;
    setPending(false);
    if (outcome.ok) onClose();
    else setLocalError(outcome.error);
  };

  const performFormulaSave = async (): Promise<void> => {
    const expression = formulaExpression.trim();
    if (expression === '') {
      setLocalError('Enter a formula');
      return;
    }
    onClearError();
    setLocalError(null);
    setFormulaIssues([]);
    setPending(true);
    const outcome = await onSaveConfig(column.name, {
      config: { expression },
      renames: [],
      removed: [],
      removeFromRows: false,
    });
    if (!mountedRef.current) return;
    setPending(false);
    if (outcome.ok) {
      onFormulaSaved?.(column.name);
      onClose();
      return;
    }
    setFormulaIssues(outcome.issues);
    setLocalError(outcome.error);
  };

  const showError = confirm === null ? (localError ?? error) : localError;

  return (
    <Modal isOpen onClose={onClose} label="Column settings" className="nn-column-settings">
      <h2>Settings for {column.name}</h2>
      {isNumber ? (
        <div className="nn-column-settings-section">
          <div className="nn-field">
            <label htmlFor="nn-number-format">Number format</label>
            <select
              id="nn-number-format"
              aria-label="Number format"
              data-autofocus
              value={format}
              disabled={disabled}
              onChange={(event) => {
                const value = event.currentTarget.value;
                if (isNumberFormat(value)) setFormat(value);
              }}
            >
              {NUMBER_FORMATS.map((option) => (
                <option key={option} value={option}>
                  {NUMBER_FORMAT_LABELS[option]}
                </option>
              ))}
            </select>
          </div>
        </div>
      ) : null}
      {isFormula ? (
        <div className="nn-column-settings-section">
          <div className="nn-field">
            <label htmlFor="nn-formula-expression">Formula expression</label>
            <FormulaEditor
              id="nn-formula-expression"
              label="Formula expression"
              testId="column-formula-expression"
              value={formulaExpression}
              onChange={(value) => {
                setFormulaExpression(value);
                setFormulaIssues([]);
                setLocalError(null);
              }}
              columns={columns}
              issues={formulaIssues}
              disabled={disabled}
            />
          </div>
        </div>
      ) : null}
      {isOptions ? (
        <div className="nn-column-settings-section">
          <h3>Options</h3>
          <div className="nn-option-list" role="list" aria-label="Options">
            {items.map((item, index) => (
              <div
                key={item.key}
                className="nn-option-row"
                role="listitem"
                data-testid="column-option-row"
              >
                <input
                  type="text"
                  aria-label={`Option name ${index + 1}`}
                  value={item.name}
                  readOnly={disabled}
                  onChange={(event) => {
                    const value = event.currentTarget.value;
                    setItems((current) =>
                      current.map((entry) =>
                        entry.key === item.key ? { ...entry, name: value } : entry,
                      ),
                    );
                    setLocalError(null);
                  }}
                />
                <select
                  aria-label={`Option color ${index + 1}`}
                  value={item.color}
                  disabled={disabled}
                  onChange={(event) => {
                    const value = event.currentTarget.value;
                    setItems((current) =>
                      current.map((entry) =>
                        entry.key === item.key && isOptionColor(value)
                          ? { ...entry, color: value }
                          : entry,
                      ),
                    );
                    setLocalError(null);
                  }}
                >
                  {OPTION_COLORS.map((color) => (
                    <option key={color} value={color}>
                      {OPTION_COLOR_LABELS[color]}
                    </option>
                  ))}
                </select>
                <span className="nn-option-actions">
                  <button
                    type="button"
                    className="nn-icon-button"
                    aria-label={`Move option ${index + 1} up`}
                    title="Move up"
                    disabled={disabled || index === 0}
                    onClick={() => setItems((current) => moveOptionDraftItem(current, index, 'up'))}
                  >
                    <Icon name="up" />
                  </button>
                  <button
                    type="button"
                    className="nn-icon-button"
                    aria-label={`Move option ${index + 1} down`}
                    title="Move down"
                    disabled={disabled || index === items.length - 1}
                    onClick={() =>
                      setItems((current) => moveOptionDraftItem(current, index, 'down'))
                    }
                  >
                    <Icon name="down" />
                  </button>
                  <button
                    type="button"
                    className="nn-icon-button"
                    aria-label={`Remove option ${index + 1}`}
                    title="Remove option"
                    disabled={disabled}
                    onClick={() => removeItem(item)}
                  >
                    <Icon name="trash" />
                  </button>
                </span>
              </div>
            ))}
          </div>
          <div className="nn-option-add">
            <input
              type="text"
              aria-label="New option name"
              value={newName}
              readOnly={disabled}
              onChange={(event) => {
                setNewName(event.currentTarget.value);
                setLocalError(null);
              }}
              onKeyDown={(event) => {
                if (event.key !== 'Enter') return;
                event.preventDefault();
                addOption();
              }}
            />
            <select
              aria-label="New option color"
              value={newColor}
              disabled={disabled}
              onChange={(event) => {
                const value = event.currentTarget.value;
                if (isOptionColor(value)) setNewColor(value);
              }}
            >
              {OPTION_COLORS.map((color) => (
                <option key={color} value={color}>
                  {OPTION_COLOR_LABELS[color]}
                </option>
              ))}
            </select>
            <button type="button" className="nn-button" disabled={disabled} onClick={addOption}>
              Add option
            </button>
          </div>
        </div>
      ) : null}
      {!isOptions && !isNumber && !isFormula ? <p>This column has no settings.</p> : null}
      {confirm !== null ? (
        <div className="nn-option-confirm" role="region" aria-label="Confirm removing used option">
          <p>{confirm.message}</p>
          <div className="nn-dialog-actions">
            <button
              type="button"
              className="nn-button"
              disabled={pending}
              onClick={() => {
                setConfirm(null);
                if (confirm.kind === 'hidden-save') onClearError();
              }}
            >
              Cancel
            </button>
            <button
              type="button"
              className="nn-button nn-button-destructive"
              data-autofocus
              disabled={disabled}
              onClick={confirmRemoval}
            >
              Remove option from all rows
            </button>
          </div>
        </div>
      ) : null}
      <ErrorAlert message={showError} />
      <div className="nn-dialog-actions">
        <button type="button" className="nn-button" disabled={pending} onClick={onClose}>
          Cancel
        </button>
        {isOptions || isNumber || isFormula ? (
          <button
            type="button"
            className="nn-button nn-button-primary"
            disabled={disabled}
            onClick={save}
          >
            Save settings
          </button>
        ) : null}
      </div>
    </Modal>
  );
}

export function ColumnDialogs({
  dialog,
  columns,
  rows,
  busy,
  error,
  onClose,
  onClearError,
  onRename,
  onDelete,
  onSaveConfig,
  onFormulaSaved,
}: ColumnDialogsProps): ReactElement | null {
  if (dialog === null) return null;
  const column = columns.find((item) => item.name === dialog.columnName);
  if (dialog.kind === 'rename') {
    return (
      <RenameColumnDialog
        key={`rename:${dialog.columnName}`}
        columnName={dialog.columnName}
        busy={busy}
        error={error}
        onClose={onClose}
        onClearError={onClearError}
        onRename={onRename}
      />
    );
  }
  if (dialog.kind === 'delete') {
    return (
      <DeleteColumnDialog
        key={`delete:${dialog.columnName}`}
        columnName={dialog.columnName}
        busy={busy}
        error={error}
        onClose={onClose}
        onClearError={onClearError}
        onDelete={onDelete}
      />
    );
  }
  return (
    <ColumnSettingsDialog
      key={`settings:${dialog.columnName}`}
      column={column}
      columnName={dialog.columnName}
      columns={columns}
      rows={rows}
      busy={busy}
      error={error}
      onClose={onClose}
      onClearError={onClearError}
      onSaveConfig={onSaveConfig}
      onFormulaSaved={onFormulaSaved}
    />
  );
}
