import { useId, useLayoutEffect, useRef } from 'react';
import type { FocusEvent, KeyboardEvent, ReactElement } from 'react';
import { hasOptions } from '../cell-value.js';
import type { CellDraft } from '../cell-value.js';
import type { DatabasePropertyDto } from '../database-client.js';
import type { RelationEditorClient } from '../relation-model.js';
import type { AfterEdit, OpenCell } from '../use-cell-edits.js';
import { editorKeyAction, isCellLeft } from './cell-editor-events.js';
import { OptionPicker } from './option-picker.js';
import { RelationEditor } from './relation-editor.js';

export interface CellEditorProps {
  readonly column: DatabasePropertyDto;
  readonly cell: OpenCell;
  /** The options of a column with a list. */
  readonly options: readonly string[];
  readonly client?: RelationEditorClient | undefined;
  readonly storedValue?: unknown;
  readonly onDraft: (draft: CellDraft) => void;
  /** `problem` tells that the control holds something that it cannot give as a value. */
  readonly onFinish: (draft: CellDraft, after: AfterEdit, problem?: string) => void;
  readonly onCancel: () => void;
}

function TextCellEditor({
  column: { name, type },
  cell,
  onDraft,
  onFinish,
  onCancel,
}: CellEditorProps): ReactElement {
  const ref = useRef<HTMLInputElement & HTMLTextAreaElement>(null);
  const errorId = useId();
  const { draft, error, focusRequest } = cell;

  useLayoutEffect(() => {
    ref.current?.focus();
    if (type !== 'date') ref.current?.select();
  }, [focusRequest, type]);

  const finish = (after: AfterEdit): void => {
    const isIncomplete = ref.current?.validity.badInput === true;
    if (isIncomplete) onFinish(draft, after, `Row ${name} must be a complete date`);
    else onFinish(draft, after);
  };
  const shared = {
    ref,
    className: 'nn-cell-input',
    'aria-label': `Edit ${name}`,
    'aria-invalid': error !== null,
    ...(error === null ? {} : { 'aria-describedby': errorId }),
    value: draft.text,
    onChange: (event: { readonly currentTarget: { readonly value: string } }) =>
      onDraft({ text: event.currentTarget.value, labels: [] }),
    onKeyDown: (event: KeyboardEvent) => {
      event.stopPropagation();
      const action = editorKeyAction(event);
      if (action === null) return;
      event.preventDefault();
      if (action === 'cancel') onCancel();
      else finish(action);
    },
    onBlur: (event: FocusEvent) => {
      if (isCellLeft(event)) finish('leave');
    },
  };
  return (
    <>
      {type === 'title' || type === 'text' ? (
        <textarea {...shared} rows={1} />
      ) : (
        <input
          {...shared}
          type={type === 'date' ? 'date' : 'text'}
          {...(type === 'number' ? { inputMode: 'decimal' } : {})}
          {...(type === 'date' ? { max: '9999-12-31' } : {})}
        />
      )}
      {error === null ? null : (
        <p id={errorId} role="alert" className="nn-cell-error" data-testid="cell-error">
          {error}
        </p>
      )}
    </>
  );
}

export function CellEditor(props: CellEditorProps): ReactElement {
  if (props.column.type === 'relation') return <RelationEditor {...props} />;
  return hasOptions(props.column.type) ? (
    <OptionPicker {...props} />
  ) : (
    <TextCellEditor {...props} />
  );
}
