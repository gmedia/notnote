import { useId, useLayoutEffect, useRef, useState } from 'react';
import type { KeyboardEvent, ReactElement } from 'react';
import { searchOptions } from '../cell-value.js';
import { optionColorOf } from '../property-config.js';
import type { CellDraft, OptionItem } from '../cell-value.js';
import type { AfterEdit } from '../use-cell-edits.js';
import { editorKeyAction, isCellLeft } from './cell-editor-events.js';
import type { CellEditorProps } from './cell-editor.js';
import { nextItem } from './editor/popup-menu.js';

const GAP = 4;
const MARGIN = 8;

/** Puts the list next to its input. It is fixed, so the scrolling table does not cut it off. */
function placeList(input: HTMLElement, list: HTMLElement): void {
  const anchor = input.getBoundingClientRect();
  const { width, height } = list.getBoundingClientRect();
  const maxLeft = document.documentElement.clientWidth - width - MARGIN;
  const below = anchor.bottom + GAP;
  const isBelow = below + height <= window.innerHeight || anchor.top < height + GAP;
  list.style.left = `${Math.max(MARGIN, Math.min(anchor.left, maxLeft))}px`;
  list.style.top = `${isBelow ? below : anchor.top - GAP - height}px`;
}

/** A list with search. Enter and Tab take the highlighted option, leaving takes the typed text. */
export function OptionPicker({
  column,
  cell,
  options,
  onDraft,
  onFinish,
  onCancel,
}: CellEditorProps): ReactElement {
  const { name, type } = column;
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const listId = useId();
  const { draft, error, focusRequest } = cell;
  const [highlight, setHighlight] = useState(draft.text.trim() === '' ? -1 : 0);
  const isMultiple = type === 'multi_select';
  const items = searchOptions(options, draft.text);
  const highlighted = items[highlight];
  const colorOf = (label: string) => optionColorOf(column, label);

  useLayoutEffect(() => inputRef.current?.focus(), [focusRequest]);

  useLayoutEffect(() => {
    const place = (): void => {
      if (inputRef.current !== null && listRef.current !== null) {
        placeList(inputRef.current, listRef.current);
      }
    };
    place();
    window.addEventListener('scroll', place, true);
    window.addEventListener('resize', place);
    return () => {
      window.removeEventListener('scroll', place, true);
      window.removeEventListener('resize', place);
    };
  });

  useLayoutEffect(() => {
    listRef.current
      ?.querySelector('[data-highlighted="true"]')
      ?.scrollIntoView({ block: 'nearest' });
  }, [highlight]);

  const choose = (labels: readonly string[]): CellDraft => ({ text: '', labels });
  const add = ({ label }: OptionItem): CellDraft => {
    if (!isMultiple) return choose([label]);
    return choose(draft.labels.includes(label) ? draft.labels : [...draft.labels, label]);
  };
  const change = (next: CellDraft): void => {
    setHighlight(next.text.trim() === '' ? -1 : 0);
    onDraft(next);
  };
  const pick = (item: OptionItem): void => {
    if (!isMultiple) return onFinish(add(item), 'stay');
    const isChosen = draft.labels.includes(item.label);
    change(isChosen ? choose(draft.labels.filter((label) => label !== item.label)) : add(item));
  };
  const finish = (after: AfterEdit): void => {
    const typed = items.find(({ label }) => label === draft.text.trim());
    const item = after === 'leave' ? typed : highlighted;
    onFinish(item === undefined ? choose(draft.labels) : add(item), after);
  };
  const onKeyDown = (event: KeyboardEvent): void => {
    event.stopPropagation();
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      setHighlight(nextItem(highlight, items.length, event.key) ?? -1);
      return;
    }
    if (event.key === 'Backspace' && draft.text === '' && draft.labels.length > 0) {
      event.preventDefault();
      return change(choose(draft.labels.slice(0, -1)));
    }
    const action = editorKeyAction(event);
    if (action === null) return;
    event.preventDefault();
    if (action === 'cancel') onCancel();
    else if (action === 'stay' && highlighted !== undefined) pick(highlighted);
    else finish(action);
  };

  return (
    <>
      {draft.labels.length > 0 ? (
        <div className="nn-cell-labels" data-testid="chosen-options">
          {draft.labels.map((label) => (
            <span key={label} className="nn-option-label" data-color={colorOf(label)}>
              {label}
            </span>
          ))}
        </div>
      ) : null}
      <input
        ref={inputRef}
        className="nn-cell-input"
        type="text"
        role="combobox"
        aria-label={`Edit ${name}`}
        aria-expanded="true"
        aria-autocomplete="list"
        aria-controls={listId}
        aria-invalid={error !== null}
        {...(error === null ? {} : { 'aria-describedby': `${listId}-error` })}
        {...(highlighted === undefined
          ? {}
          : { 'aria-activedescendant': `${listId}-${highlight}` })}
        placeholder="Search or add an option"
        value={draft.text}
        onChange={(event) => change({ text: event.currentTarget.value, labels: draft.labels })}
        onKeyDown={onKeyDown}
        onBlur={(event) => {
          if (isCellLeft(event)) finish('leave');
        }}
      />
      {error === null ? null : (
        <p id={`${listId}-error`} role="alert" className="nn-cell-error" data-testid="cell-error">
          {error}
        </p>
      )}
      <div
        ref={listRef}
        className="nn-menu nn-cell-menu"
        onMouseDown={(event) => event.preventDefault()}
      >
        <div
          id={listId}
          role="listbox"
          aria-label={`Options of ${name}`}
          aria-multiselectable={isMultiple}
        >
          {items.map((item, index) => (
            <div
              key={`${item.isNew}:${item.label}`}
              id={`${listId}-${index}`}
              role="option"
              className="nn-option"
              aria-selected={draft.labels.includes(item.label)}
              data-highlighted={index === highlight}
              onClick={() => pick(item)}
            >
              <span className="nn-option-dot" data-color={colorOf(item.label)} aria-hidden="true" />
              {item.isNew ? `Add "${item.label}"` : item.label}
            </div>
          ))}
          {!isMultiple && draft.labels.length > 0 && draft.text === '' ? (
            <div
              role="option"
              className="nn-option"
              aria-selected={false}
              onClick={() => onFinish(choose([]), 'stay')}
            >
              No value
            </div>
          ) : null}
        </div>
        {items.length === 0 ? <p>Type to add an option</p> : null}
      </div>
    </>
  );
}
