import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { KeyboardEvent, ReactElement } from 'react';
import type { ApiClientIssue } from '../api.js';
import type { DatabasePropertyDto } from '../database-client.js';
import { applyFormulaSuggestion, formulaSuggestions, markFormulaError } from '../formula-editor.js';
import type { FormulaSuggestion } from '../formula-editor.js';
import { FORMULA_FUNCTIONS } from '../formula-functions.js';

export interface FormulaEditorProps {
  readonly value: string;
  readonly onChange: (value: string) => void;
  readonly columns: readonly DatabasePropertyDto[];
  readonly issues?: readonly ApiClientIssue[] | undefined;
  readonly disabled?: boolean | undefined;
  readonly label: string;
  readonly testId: string;
  readonly id?: string | undefined;
  readonly placeholder?: string | undefined;
}

export function FormulaEditor({
  value,
  onChange,
  columns,
  issues = [],
  disabled = false,
  label,
  testId,
  id,
  placeholder,
}: FormulaEditorProps): ReactElement {
  const listId = useId();
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const pendingCaretRef = useRef<number | null>(null);
  const blurTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [caret, setCaret] = useState(value.length);
  const [open, setOpen] = useState(false);
  const [activeIndex, setActiveIndex] = useState(0);
  const suggestions = useMemo(
    () => formulaSuggestions(value, caret, columns),
    [value, caret, columns],
  );
  const items = suggestions.items;
  const showSuggestions = open && !disabled && items.length > 0;
  const active = items.length === 0 ? -1 : Math.min(activeIndex, items.length - 1);
  const activeId = active >= 0 ? `${listId}-option-${active}` : undefined;

  useEffect(
    () => () => {
      if (blurTimerRef.current !== null) clearTimeout(blurTimerRef.current);
    },
    [],
  );

  useLayoutEffect(() => {
    const nextCaret = pendingCaretRef.current;
    if (nextCaret === null) return;
    pendingCaretRef.current = null;
    const input = inputRef.current;
    if (input === null) return;
    input.focus();
    input.setSelectionRange(nextCaret, nextCaret);
  }, [value]);

  const clearBlurTimer = (): void => {
    if (blurTimerRef.current === null) return;
    clearTimeout(blurTimerRef.current);
    blurTimerRef.current = null;
  };

  const selectSuggestion = (suggestion: FormulaSuggestion): void => {
    clearBlurTimer();
    const result = applyFormulaSuggestion(value, caret, suggestion);
    pendingCaretRef.current = result.caret;
    setCaret(result.caret);
    setOpen(false);
    setActiveIndex(0);
    if (result.expression !== value) onChange(result.expression);
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>): void => {
    if (!showSuggestions) return;
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      setActiveIndex((index) => (index + 1) % items.length);
      return;
    }
    if (event.key === 'ArrowUp') {
      event.preventDefault();
      setActiveIndex((index) => (index - 1 + items.length) % items.length);
      return;
    }
    if ((event.key === 'Enter' && !event.shiftKey) || event.key === 'Tab') {
      const suggestion = items[active];
      if (suggestion === undefined) return;
      event.preventDefault();
      selectSuggestion(suggestion);
      return;
    }
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      setOpen(false);
    }
  };

  const updateCaret = (): void => {
    const input = inputRef.current;
    if (input === null) return;
    setCaret(input.selectionStart ?? input.value.length);
  };

  return (
    <div className="nn-formula-editor" data-testid={`${testId}-editor`}>
      <textarea
        ref={inputRef}
        {...(id === undefined ? {} : { id })}
        aria-label={label}
        aria-invalid={issues.length > 0}
        aria-autocomplete="list"
        aria-expanded={showSuggestions}
        {...(showSuggestions ? { 'aria-controls': listId } : {})}
        {...(activeId === undefined ? {} : { 'aria-activedescendant': activeId })}
        data-testid={testId}
        className="nn-formula-input"
        rows={2}
        spellCheck={false}
        placeholder={placeholder}
        value={value}
        readOnly={disabled}
        onChange={(event) => {
          const next = event.currentTarget.value;
          setCaret(event.currentTarget.selectionStart ?? next.length);
          setActiveIndex(0);
          setOpen(true);
          onChange(next);
        }}
        onFocus={() => {
          clearBlurTimer();
          updateCaret();
          setOpen(true);
        }}
        onBlur={(event) => {
          if (
            event.relatedTarget instanceof Node &&
            event.currentTarget.parentElement?.contains(event.relatedTarget)
          ) {
            return;
          }
          clearBlurTimer();
          blurTimerRef.current = setTimeout(() => {
            blurTimerRef.current = null;
            setOpen(false);
          }, 120);
        }}
        onClick={updateCaret}
        onKeyUp={(event) => {
          if (event.key.startsWith('Arrow') || event.key === 'Home' || event.key === 'End') {
            updateCaret();
          }
        }}
        onKeyDown={handleKeyDown}
      />
      {showSuggestions ? (
        <ul
          id={listId}
          className="nn-formula-suggestions"
          role="listbox"
          aria-label="Formula suggestions"
          data-testid="formula-suggestions"
        >
          {items.map((item, index) => (
            <li key={`${item.kind}:${item.name}`} role="presentation">
              <button
                type="button"
                id={`${listId}-option-${index}`}
                role="option"
                aria-selected={index === active}
                tabIndex={-1}
                className="nn-formula-suggestion"
                data-kind={item.kind}
                data-testid={`formula-suggestion-${item.kind}`}
                data-active={index === active ? 'true' : undefined}
                onMouseDown={(event) => event.preventDefault()}
                onMouseEnter={() => setActiveIndex(index)}
                onClick={() => selectSuggestion(item)}
              >
                <span className="nn-formula-suggestion-name">{item.name}</span>
                <span className="nn-formula-suggestion-detail">{item.detail}</span>
              </button>
            </li>
          ))}
        </ul>
      ) : null}
      {issues.length > 0 ? (
        <div className="nn-formula-errors" role="alert" data-testid="formula-issues">
          {issues.map((issue, index) => {
            const mark = markFormulaError(value, issue.position);
            return (
              <div
                key={`${issue.position}:${index}`}
                className="nn-formula-issue"
                data-testid="formula-issue"
                data-position={mark.position}
              >
                <pre className="nn-formula-error-expression" aria-hidden="true">
                  <span>{mark.before}</span>
                  <mark data-testid="formula-error-mark">{mark.at}</mark>
                  <span>{mark.after}</span>
                </pre>
                <p className="nn-formula-error-message">
                  {`At position ${mark.position}: ${issue.message}`}
                </p>
              </div>
            );
          })}
        </div>
      ) : null}
      <details className="nn-formula-help" data-testid="formula-help">
        <summary>Formula help</summary>
        <p className="nn-formula-help-hint">
          {
            'Use prop("Column") for a column value. Operators: + - * / % ^ = == != < <= > >= and or not ? :'
          }
        </p>
        <ul className="nn-formula-help-list" aria-label="Formula functions">
          {FORMULA_FUNCTIONS.map(({ name, example }) => (
            <li key={name}>
              <code>{name}</code>
              <span>{` \u2014 ${example}`}</span>
            </li>
          ))}
        </ul>
      </details>
    </div>
  );
}
