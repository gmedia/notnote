import { useState } from 'react';
import type { KeyboardEvent, ReactElement } from 'react';
import { moveDestinations } from '../destinations.js';
import { nextListIndex } from '../list-keys.js';
import { pageDisplayTitle } from '../tree-model.js';
import type { PageDto } from '../types.js';
import { Icon } from './icons.js';
import { Modal } from './modal.js';
import { PageGlyph } from './page-glyph.js';

export interface MovePageDialogProps {
  readonly pages: readonly PageDto[];
  /** `null` while closed. */
  readonly page: PageDto | null;
  readonly onMove: (pageId: string, parentId: string | null) => void;
  readonly onClose: () => void;
}

function DestinationList(props: MovePageDialogProps & { readonly page: PageDto }): ReactElement {
  const [query, setQuery] = useState('');
  const [active, setActive] = useState(0);
  const destinations = moveDestinations(props.pages, props.page.id, query);
  const current = Math.min(active, Math.max(destinations.length - 1, 0));
  const optionId = (index: number): string => `nn-destination-${index}`;

  const choose = (parentId: string | null): void => {
    props.onClose();
    props.onMove(props.page.id, parentId);
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLInputElement>): void => {
    if (event.key === 'Enter') {
      event.preventDefault();
      const target = destinations[current];
      if (target !== undefined) choose(target.id);
      return;
    }
    if (event.key === 'Home' || event.key === 'End') return;
    const next = nextListIndex(event.key, current, destinations.length);
    if (next === null) return;
    event.preventDefault();
    setActive(next);
    document.getElementById(optionId(next))?.scrollIntoView({ block: 'nearest' });
  };

  return (
    <>
      <h2 id="nn-move-title">Move “{pageDisplayTitle(props.page.title)}” to</h2>
      <input
        className="nn-input"
        data-autofocus
        role="combobox"
        aria-label="Search destinations"
        aria-expanded="true"
        aria-controls="nn-destinations"
        aria-activedescendant={destinations.length > 0 ? optionId(current) : undefined}
        placeholder="Search pages…"
        value={query}
        onChange={(event) => {
          setQuery(event.currentTarget.value);
          setActive(0);
        }}
        onKeyDown={handleKeyDown}
      />
      <ul id="nn-destinations" role="listbox" aria-label="Destinations" className="nn-options">
        {destinations.map((target, index) => (
          <li
            key={target.id ?? ''}
            id={optionId(index)}
            role="option"
            aria-selected={index === current}
            data-page-id={target.id ?? ''}
            className="nn-option"
            onMouseMove={() => setActive(index)}
            onClick={() => choose(target.id)}
          >
            {target.id === null ? <Icon name="sidebar" /> : <PageGlyph icon={target.icon} />}
            <span className="nn-option-title">{target.title}</span>
            {target.path !== '' ? <span className="nn-option-path">{target.path}</span> : null}
          </li>
        ))}
      </ul>
      {destinations.length === 0 ? (
        <p className="nn-muted" role="status">
          No page to move to
        </p>
      ) : null}
    </>
  );
}

export function MovePageDialog(props: MovePageDialogProps): ReactElement {
  return (
    <Modal isOpen={props.page !== null} labelledBy="nn-move-title" onClose={props.onClose}>
      {props.page !== null ? (
        <DestinationList key={props.page.id} {...props} page={props.page} />
      ) : null}
    </Modal>
  );
}
