import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import type { FormEvent, ReactElement } from 'react';
import { addColumnDrafts } from '../add-column-draft.js';
import type { AddColumnDraft } from '../add-column-draft.js';
import {
  ADD_COLUMN_DESCRIPTIONS,
  ADD_COLUMN_TYPES,
  validateNewColumnDraft,
} from '../add-column-model.js';
import { ApiClientError, formatRequestError } from '../api.js';
import type { ApiClientIssue } from '../api.js';
import { rollupFunctionLabel, rollupFunctionsFor } from '../computed-values.js';
import type { DatabaseClient, DatabaseItemDto, DatabasePropertyDto } from '../database-client.js';
import {
  buildNewColumnConfig,
  rollupRelationColumns,
  rollupTargetColumns,
} from '../new-column-config.js';
import type { NewColumnConfigDraft } from '../new-column-config.js';
import { FormulaEditor } from './formula-editor.js';

export interface AddColumnFormProps {
  readonly scopeKey: string;
  readonly client: Pick<DatabaseClient, 'addProperty' | 'listDatabases'>;
  readonly dataSourceId: string;
  readonly columns: readonly DatabasePropertyDto[];
  readonly databases: readonly DatabaseItemDto[];
  readonly disabled: boolean;
  readonly isCurrent: () => boolean;
  readonly onDatabaseUpdated: (dataSourceId: string, database: DatabaseItemDto) => void;
  readonly onReloadRows: (dataSourceId: string) => Promise<string | null>;
  readonly onPendingChange: (pending: boolean) => void;
  readonly onFormulaSaved?: ((columnName: string) => void) | undefined;
}

/** Keeps a draft per database, workspace and user scope so switching back restores it. */
export function AddColumnForm({
  scopeKey,
  client,
  dataSourceId,
  columns,
  databases,
  disabled,
  isCurrent,
  onDatabaseUpdated,
  onReloadRows,
  onPendingChange,
  onFormulaSaved,
}: AddColumnFormProps): ReactElement {
  const draft = useSyncExternalStore(
    addColumnDrafts.subscribe,
    () => addColumnDrafts.get(scopeKey),
    () => addColumnDrafts.get(scopeKey),
  );
  const pending = useSyncExternalStore(
    addColumnDrafts.subscribe,
    () => addColumnDrafts.isPending(scopeKey),
    () => addColumnDrafts.isPending(scopeKey),
  );
  const [error, setError] = useState<string | null>(null);
  const [formulaIssues, setFormulaIssues] = useState<readonly ApiClientIssue[]>([]);
  const draftRef = useRef<AddColumnDraft>(draft);
  draftRef.current = draft;
  const { name, type, config } = draft;
  const mountedRef = useRef(true);
  const hasTitleColumn = columns.some((column) => column.type === 'title');
  const relationColumns = rollupRelationColumns(columns);
  const selectedRelation = relationColumns.some((column) => column.name === config.rollupRelation)
    ? config.rollupRelation
    : (relationColumns[0]?.name ?? '');
  const targetColumns = rollupTargetColumns(columns, databases, selectedRelation);
  const selectedProperty = targetColumns.some((column) => column.name === config.rollupProperty)
    ? config.rollupProperty
    : (targetColumns[0]?.name ?? '');
  const selectedPropertyType = targetColumns.find(
    (column) => column.name === selectedProperty,
  )?.type;
  const functionChoices = rollupFunctionsFor(selectedPropertyType ?? '');
  const selectedFunction =
    functionChoices.find((item) => item === config.rollupFunction) ?? functionChoices[0] ?? '';
  const effectiveConfig: NewColumnConfigDraft = {
    ...config,
    rollupRelation: selectedRelation,
    rollupProperty: selectedProperty,
    rollupFunction: selectedFunction,
  };

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const updateDraft = (next: AddColumnDraft): void => {
    draftRef.current = next;
    addColumnDrafts.set(scopeKey, next);
  };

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
    const built = buildNewColumnConfig(draft.type, columns, databases, effectiveConfig);
    if (!built.ok) {
      setError(built.message);
      return;
    }
    setError(null);
    setFormulaIssues([]);
    const addedName = draft.name;
    const addedType = draft.type;
    const submitted = addColumnDrafts.beginSubmit(scopeKey);
    onPendingChange(true);
    let added = false;
    try {
      await client.addProperty(dataSourceId, {
        name: draft.name,
        type: draft.type,
        ...(built.config === null ? {} : { config: built.config }),
      });
      added = true;
      addColumnDrafts.clearIfRevision(scopeKey, submitted.revision);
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
      if (addedType === 'formula') onFormulaSaved?.(addedName);
      if (mountedRef.current) setError(null);
    } catch (err) {
      if (!isCurrent()) return;
      if (err instanceof ApiClientError && err.issues.length > 0) {
        setFormulaIssues(err.issues);
      } else {
        setFormulaIssues([]);
      }
      const prefix = added ? 'Column added, but the table could not be reloaded: ' : '';
      if (mountedRef.current) setError(prefix + formatRequestError(err));
    } finally {
      addColumnDrafts.finishSubmit(scopeKey, submitted.token);
      onPendingChange(false);
    }
  };

  const updateConfig = (patch: Partial<NewColumnConfigDraft>): void => {
    const current = draftRef.current;
    updateDraft({ ...current, config: { ...current.config, ...patch } });
    setError(null);
    if (patch.formulaExpression !== undefined) setFormulaIssues([]);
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
          onChange={(event) => {
            updateDraft({ ...draftRef.current, name: event.currentTarget.value });
          }}
        />
        <select
          aria-label="Existing table new column type"
          data-testid="add-existing-column-type"
          value={type}
          disabled={disabled || pending}
          onChange={(event) => {
            const value = event.currentTarget.value;
            const found = ADD_COLUMN_TYPES.find((known) => known === value);
            if (found !== undefined) {
              updateDraft({ ...draftRef.current, type: found });
              setError(null);
              setFormulaIssues([]);
            }
          }}
        >
          {ADD_COLUMN_TYPES.map((option) => (
            <option key={option} value={option} disabled={option === 'title' && hasTitleColumn}>
              {`${option} — ${ADD_COLUMN_DESCRIPTIONS[option]}`}
            </option>
          ))}
        </select>
        {type === 'relation' ? (
          <>
            <select
              aria-label="Database to link to"
              data-testid="add-existing-column-relation-target"
              value={config.relationTargetId}
              disabled={disabled || pending}
              onChange={(event) => updateConfig({ relationTargetId: event.currentTarget.value })}
            >
              <option value="">Select a database</option>
              {databases.map((database) => (
                <option key={database.dataSourceId} value={database.dataSourceId}>
                  {database.title}
                </option>
              ))}
            </select>
            <select
              aria-label="Relation limit"
              data-testid="add-existing-column-relation-limit"
              value={config.relationLimit}
              disabled={disabled || pending}
              onChange={(event) => {
                const value = event.currentTarget.value;
                if (value === 'one' || value === 'many') {
                  updateConfig({ relationLimit: value });
                }
              }}
            >
              <option value="many">Many rows</option>
              <option value="one">One row</option>
            </select>
          </>
        ) : null}
        {type === 'rollup' ? (
          <>
            <select
              aria-label="Relation column"
              data-testid="add-existing-column-rollup-relation"
              value={selectedRelation}
              disabled={disabled || pending || relationColumns.length === 0}
              onChange={(event) => {
                const relation = event.currentTarget.value;
                const nextColumns = rollupTargetColumns(columns, databases, relation);
                const first = nextColumns[0];
                updateConfig({
                  rollupRelation: relation,
                  rollupProperty: first?.name ?? '',
                  rollupFunction: rollupFunctionsFor(first?.type ?? '')[0] ?? '',
                });
              }}
            >
              {relationColumns.length === 0 ? (
                <option value="">Add a relation column first</option>
              ) : (
                relationColumns.map((column) => (
                  <option key={column.name} value={column.name}>
                    {column.name}
                  </option>
                ))
              )}
            </select>
            <select
              aria-label="Linked column"
              data-testid="add-existing-column-rollup-property"
              value={selectedProperty}
              disabled={disabled || pending || targetColumns.length === 0}
              onChange={(event) => {
                const property = event.currentTarget.value;
                const found = targetColumns.find((column) => column.name === property);
                updateConfig({
                  rollupProperty: property,
                  rollupFunction: rollupFunctionsFor(found?.type ?? '')[0] ?? '',
                });
              }}
            >
              {targetColumns.length === 0 ? (
                <option value="">No columns</option>
              ) : (
                targetColumns.map((column) => (
                  <option key={column.name} value={column.name}>
                    {`${column.name} (${column.type})`}
                  </option>
                ))
              )}
            </select>
            <select
              aria-label="Rollup function"
              data-testid="add-existing-column-rollup-function"
              value={selectedFunction}
              disabled={disabled || pending || functionChoices.length === 0}
              onChange={(event) => updateConfig({ rollupFunction: event.currentTarget.value })}
            >
              {functionChoices.length === 0 ? (
                <option value="">No functions</option>
              ) : (
                functionChoices.map((name) => (
                  <option key={name} value={name}>
                    {rollupFunctionLabel(name)}
                  </option>
                ))
              )}
            </select>
          </>
        ) : null}
        {type === 'formula' ? (
          <FormulaEditor
            label="Formula expression"
            testId="add-existing-column-formula"
            value={config.formulaExpression}
            onChange={(value) => updateConfig({ formulaExpression: value })}
            columns={columns}
            issues={formulaIssues}
            disabled={disabled || pending}
            placeholder='prop("Price") * prop("Count")'
          />
        ) : null}
        <button
          type="submit"
          data-testid="add-existing-column-submit"
          disabled={disabled || pending}
        >
          Add column to table
        </button>
        <p className="nn-add-column-description" data-testid="add-existing-column-description">
          {ADD_COLUMN_DESCRIPTIONS[type]}
        </p>
      </form>
      {error !== null ? (
        <div role="alert" data-testid="add-existing-column-error">
          {error}
        </div>
      ) : null}
    </>
  );
}
