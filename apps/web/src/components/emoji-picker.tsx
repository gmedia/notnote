import { useRef, useState } from 'react';
import type { KeyboardEvent, ReactElement } from 'react';
import { EMOJI_CATEGORIES, searchEmoji } from '../emoji-data.js';
import { nextGridIndex } from '../grid-keys.js';
import { Icon } from './icons.js';
import { Modal } from './modal.js';

export interface EmojiPickerProps {
  readonly isOpen: boolean;
  readonly hasIcon: boolean;
  /** `null` removes the icon. */
  readonly onPick: (emoji: string | null) => void;
  readonly onClose: () => void;
}

function PickerContent(props: EmojiPickerProps): ReactElement {
  const [query, setQuery] = useState('');
  const [active, setActive] = useState(0);
  const gridRef = useRef<HTMLDivElement>(null);
  const groups = searchEmoji(query);
  const choices = groups.flatMap((group) => group.emoji);

  const buttons = (): HTMLButtonElement[] =>
    Array.from(gridRef.current?.querySelectorAll<HTMLButtonElement>('button') ?? []);

  const focusChoice = (index: number): void => {
    setActive(index);
    buttons()[index]?.focus();
  };

  const handleSearchKey = (event: KeyboardEvent<HTMLInputElement>): void => {
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      focusChoice(0);
    } else if (event.key === 'Enter') {
      event.preventDefault();
      const first = choices[0];
      if (first !== undefined) props.onPick(first.emoji);
    }
  };

  const handleGridKey = (event: KeyboardEvent<HTMLDivElement>): void => {
    const all = buttons();
    const index = all.indexOf(event.target as HTMLButtonElement);
    const cells = all.map((button) => ({ x: button.offsetLeft, y: button.offsetTop }));
    const next = nextGridIndex(event.key, index, cells);
    if (next === null) return;
    event.preventDefault();
    focusChoice(next);
  };

  let position = -1;
  return (
    <>
      <div className="nn-modal-header">
        <h2 id="nn-emoji-title">Page icon</h2>
        <span className="nn-header-actions">
          {props.hasIcon ? (
            <button
              type="button"
              className="nn-quiet-button nn-remove-icon"
              aria-label="Remove icon"
              onClick={() => props.onPick(null)}
            >
              Remove
            </button>
          ) : null}
          <button
            type="button"
            className="nn-icon-button"
            aria-label="Close icon picker"
            onClick={props.onClose}
          >
            <Icon name="close" />
          </button>
        </span>
      </div>
      <input
        className="nn-input"
        type="search"
        data-autofocus
        aria-label="Search emoji"
        placeholder="Search emoji…"
        autoComplete="off"
        value={query}
        onChange={(event) => {
          setQuery(event.currentTarget.value);
          setActive(0);
        }}
        onKeyDown={handleSearchKey}
      />
      {query === '' ? (
        <div className="nn-emoji-categories" role="group" aria-label="Categories">
          {EMOJI_CATEGORIES.map((group) => (
            <button
              key={group.name}
              type="button"
              className="nn-quiet-button"
              onClick={() => {
                const start = choices.findIndex((choice) => choice === group.emoji[0]);
                buttons()[start]?.scrollIntoView({ block: 'center' });
                focusChoice(start);
              }}
            >
              {group.name}
            </button>
          ))}
        </div>
      ) : null}
      <div ref={gridRef} className="nn-emoji-scroll" onKeyDown={handleGridKey}>
        {groups.map((group) => (
          <div key={group.name} role="group" aria-label={group.name}>
            <p className="nn-emoji-heading">{group.name}</p>
            <div className="nn-emoji-grid">
              {group.emoji.map((choice) => {
                position += 1;
                const index = position;
                return (
                  <button
                    key={choice.emoji}
                    type="button"
                    className="nn-emoji-choice"
                    aria-label={choice.name}
                    title={choice.name}
                    tabIndex={index === active ? 0 : -1}
                    onFocus={() => setActive(index)}
                    onClick={() => props.onPick(choice.emoji)}
                  >
                    {choice.emoji}
                  </button>
                );
              })}
            </div>
          </div>
        ))}
        {choices.length === 0 ? (
          <p className="nn-muted" role="status">
            No emoji matches.
          </p>
        ) : null}
      </div>
    </>
  );
}

export function EmojiPicker(props: EmojiPickerProps): ReactElement {
  return (
    <Modal
      isOpen={props.isOpen}
      labelledBy="nn-emoji-title"
      className="nn-picker"
      onClose={props.onClose}
    >
      {props.isOpen ? <PickerContent {...props} /> : null}
    </Modal>
  );
}
