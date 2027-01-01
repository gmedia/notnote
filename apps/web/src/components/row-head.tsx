import { useLayoutEffect, useRef } from 'react';
import type { KeyboardEvent, MouseEvent, ReactElement } from 'react';
import { rowLabel } from '../bulk-rows.js';
import { columnStop } from '../cell-grid.js';
import type { CellSaves, CellSavesState } from '../cell-saves.js';
import { columnOptions, hasOptions } from '../cell-value.js';
import type { DatabasePropertyDto, DatabaseRowDto } from '../database-client.js';
import type { OpenRow } from '../use-open-row.js';
import { CellContent } from './cell-content.js';
import { CellEditor } from './cell-editor.js';
import { editorKeyAction } from './cell-editor-events.js';
import { CellSaveFailures } from './cell-save-failures.js';
import { useFieldHeight } from './page-title.js';

export interface RowHeadProps {
  readonly open: OpenRow;
  /** The rows of the table: their labels are the options of a list. */
  readonly rows: readonly DatabaseRowDto[];
  readonly columns: readonly DatabasePropertyDto[];
  readonly saves: CellSaves;
  readonly savesState: CellSavesState;
  readonly locked: boolean;
  /** Enter in the title goes on to the text of the page. */
  readonly onEnter: () => void;
}

type RowTitleProps = Pick<RowHeadProps, 'open' | 'locked' | 'onEnter'> & { readonly name: string };

function RowTitle({ open: { row, edits }, name, locked, onEnter }: RowTitleProps): ReactElement {
  const ref = useRef<HTMLTextAreaElement>(null);
  const cell = edits.cell?.column === name ? edits.cell : null;
  const saved = row.values[name];
  const value = cell?.draft.text ?? (typeof saved === 'string' ? saved : '');
  const isOpen = cell !== null;
  useFieldHeight(ref, value);

  useLayoutEffect(() => {
    if (isOpen) ref.current?.focus();
  }, [isOpen, cell?.focusRequest]);

  const finish = (): void => {
    if (cell !== null) edits.finish(cell.draft, 'leave');
  };
  const handleKeyDown = (event: KeyboardEvent): void => {
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') return finish();
    const action = editorKeyAction(event);
    if (action === 'stay') {
      event.preventDefault();
      finish();
      if (edits.mayOpen()) onEnter();
    } else if (action === 'cancel' && isOpen) {
      event.preventDefault();
      event.stopPropagation();
      edits.cancel();
    }
  };

  return (
    <div className="nn-title">
      <h2>
        <textarea
          ref={ref}
          rows={1}
          aria-label="Page title"
          aria-invalid={cell !== null && cell.error !== null}
          data-testid="page-title"
          data-stop={columnStop(name)}
          placeholder="Untitled"
          value={value}
          readOnly={locked}
          onChange={(event) => {
            const text = event.currentTarget.value.replace(/[\r\n]+/g, ' ');
            if (!isOpen) {
              if (!edits.mayOpen()) return;
              edits.open(row, name);
            }
            edits.change({ text, labels: [] });
          }}
          onBlur={(event) => {
            if (document.activeElement !== event.target) finish();
          }}
          onKeyDown={handleKeyDown}
        />
      </h2>
      {cell !== null && cell.error !== null ? (
        <p role="alert" className="nn-form-error" data-testid="cell-error">
          {cell.error}
        </p>
      ) : null}
    </div>
  );
}

/** The title and the columns of a row, above the text of its page. */
export function RowHead(props: RowHeadProps): ReactElement {
  const { open, rows, columns, saves, savesState, locked } = props;
  const { row, edits, leave, loadError, retryLoad } = open;
  const { cell, focusRef } = edits;
  const ref = useRef<HTMLDivElement>(null);
  const title = columns.find(({ type }) => type === 'title');
  const others = columns.filter((column) => column !== title);

  useLayoutEffect(() => {
    const target = focusRef.current;
    if (target === null || ref.current === null) return;
    focusRef.current = null;
    [...ref.current.querySelectorAll<HTMLElement>('[data-stop]')]
      .find(({ dataset }) => dataset['stop'] === target.stop)
      ?.focus();
  });

  const use = (name: string | undefined): void => {
    const column = others.find((item) => item.name === name);
    if (column === undefined || cell?.column === name) return;
    if (column.type === 'checkbox') edits.toggle(row, column.name);
    else edits.open(row, column.name);
  };
  const handleClick = (event: MouseEvent<HTMLTableElement>): void => {
    if (!(event.target instanceof Element) || event.target.closest('a') !== null) return;
    use(event.target.closest<HTMLElement>('[data-cell]')?.dataset['column']);
  };
  const handleKeyDown = (event: KeyboardEvent<HTMLTableElement>): void => {
    const element = event.target;
    if (!(element instanceof HTMLElement) || !('cell' in element.dataset)) return;
    if (event.altKey || event.shiftKey) return;
    const { key } = event;
    if (event.ctrlKey || event.metaKey) {
      const link = element.querySelector<HTMLElement>('a[href]');
      if (key === 'Enter' && link !== null) {
        event.preventDefault();
        link.click();
      }
      return;
    }
    if (
      key === 'Enter' ||
      key === 'F2' ||
      (key === ' ' && element.dataset['type'] === 'checkbox')
    ) {
      event.preventDefault();
      return use(element.dataset['column']);
    }
    if (key !== 'ArrowDown' && key !== 'ArrowUp') return;
    event.preventDefault();
    const cells = [...event.currentTarget.querySelectorAll<HTMLElement>('[data-cell]')];
    cells[cells.indexOf(element) + (key === 'ArrowDown' ? 1 : -1)]?.focus();
  };

  const canEdit = (name: string): boolean => !locked && columns.some((item) => item.name === name);
  return (
    <div ref={ref} className="nn-row-head" data-testid="row-head">
      {title === undefined ? (
        <div className="nn-title">
          <h2>{rowLabel(row, columns)}</h2>
        </div>
      ) : (
        <RowTitle open={open} name={title.name} locked={locked} onEnter={props.onEnter} />
      )}
      {loadError !== null ? (
        <div role="alert" className="nn-cell-failure" data-testid="row-load-error">
          <div>{`The newest values of this row could not be loaded: ${loadError}`}</div>
          <button type="button" onClick={retryLoad}>
            Retry
          </button>
        </div>
      ) : null}
      <CellSaveFailures
        failures={savesState.failures.filter(({ rowId }) => rowId === row.id)}
        canEdit={({ column }) => canEdit(column)}
        onEdit={({ id, column, draft }) => {
          if (!leave()) return;
          edits.open(row, column, draft);
          saves.dismiss(id);
        }}
        onDismiss={(id) => saves.dismiss(id)}
      />
      {others.length > 0 ? (
        <table
          role="grid"
          aria-label="Properties"
          className="nn-row-properties"
          onClick={handleClick}
          onKeyDown={handleKeyDown}
        >
          <tbody>
            {others.map((column) => {
              const { name, type } = column;
              const openCell = cell?.column === name ? cell : null;
              const labels = openCell?.initial.labels ?? [];
              const known = hasOptions(type) ? columnOptions([...rows, row], name, labels) : [];
              return (
                <tr key={name}>
                  <th scope="row">{name}</th>
                  <td
                    data-cell=""
                    data-column={name}
                    data-stop={columnStop(name)}
                    data-type={type}
                    tabIndex={openCell === null ? 0 : -1}
                    {...(locked ? { 'aria-disabled': true } : {})}
                  >
                    {openCell === null ? (
                      <CellContent
                        name={name}
                        type={type}
                        value={row.values[name]}
                        config={column.config}
                      />
                    ) : (
                      <CellEditor
                        column={column}
                        cell={openCell}
                        options={[...new Set([...known, ...openCell.draft.labels])]}
                        onDraft={edits.change}
                        onFinish={edits.finish}
                        onCancel={edits.cancel}
                      />
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      ) : null}
    </div>
  );
}
