import { useRef, useState } from 'react';
import type { DragEvent, KeyboardEvent, ReactElement } from 'react';
import { dropIndex, moveItem } from '../favorite-order.js';
import { nextListIndex } from '../list-keys.js';
import { pageDisplayTitle } from '../tree-model.js';
import type { PageDto } from '../types.js';
import { Icon } from './icons.js';
import { Menu } from './menu.js';
import { PageGlyph } from './page-glyph.js';
import { menuItem, pageRowItems } from './page-menu-items.js';
import type { PageRowActions } from './page-menu-items.js';

export interface FavoritesSectionProps {
  /** In the order of the user. */
  readonly pages: readonly PageDto[];
  readonly openPageId: string | null;
  readonly actions: PageRowActions;
  readonly onOpen: (pageId: string) => void;
  readonly onReorder: (pageIds: readonly string[]) => void;
}

interface DropTarget {
  readonly pageId: string;
  readonly isAfter: boolean;
}

export function FavoritesSection(props: FavoritesSectionProps): ReactElement | null {
  const { pages } = props;
  const listRef = useRef<HTMLUListElement>(null);
  const [focusedId, setFocusedId] = useState<string | null>(null);
  const [draggedId, setDraggedId] = useState<string | null>(null);
  const [drop, setDrop] = useState<DropTarget | null>(null);
  const [announcement, setAnnouncement] = useState('');
  if (pages.length === 0) return null;

  const ids = pages.map((page) => page.id);
  const tabId = focusedId !== null && ids.includes(focusedId) ? focusedId : ids[0];

  const focusRow = (pageId: string): void => {
    listRef.current?.querySelector<HTMLElement>(`[data-favorite-open="${pageId}"]`)?.focus();
  };

  const reorder = (pageId: string, to: number): void => {
    const next = moveItem(ids, pageId, to);
    if (next === ids) return;
    props.onReorder(next);
    const title = pages.find((page) => page.id === pageId)?.title ?? '';
    setAnnouncement(
      `${pageDisplayTitle(title)} moved to position ${next.indexOf(pageId) + 1} of ${next.length}`,
    );
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLButtonElement>, index: number): void => {
    const pageId = ids[index];
    if (pageId === undefined) return;
    if (event.altKey && (event.key === 'ArrowUp' || event.key === 'ArrowDown')) {
      event.preventDefault();
      reorder(pageId, index + (event.key === 'ArrowUp' ? -1 : 1));
      // React moves the row in the DOM, which can drop the focus.
      requestAnimationFrame(() => focusRow(pageId));
      return;
    }
    const next = nextListIndex(event.key, index, ids.length);
    const nextId = next === null ? undefined : ids[next];
    if (nextId === undefined) return;
    event.preventDefault();
    focusRow(nextId);
  };

  const dragOver = (event: DragEvent<HTMLLIElement>, pageId: string): void => {
    if (draggedId === null) return;
    event.preventDefault();
    const box = event.currentTarget.getBoundingClientRect();
    const isAfter = event.clientY > box.top + box.height / 2;
    if (drop?.pageId !== pageId || drop.isAfter !== isAfter) setDrop({ pageId, isAfter });
  };

  const endDrag = (): void => {
    setDraggedId(null);
    setDrop(null);
  };

  return (
    <section aria-label="Favorites" className="nn-sidebar-section">
      <h2>Favorites</h2>
      <ul ref={listRef} className="nn-favorites">
        {pages.map((page, index) => (
          <li
            key={page.id}
            data-favorite-id={page.id}
            data-drop={
              drop?.pageId === page.id && draggedId !== page.id
                ? drop.isAfter
                  ? 'after'
                  : 'before'
                : undefined
            }
            className="nn-favorite-row"
            draggable
            onDragStart={(event) => {
              event.dataTransfer.setData('text/plain', pageDisplayTitle(page.title));
              event.dataTransfer.effectAllowed = 'move';
              setDraggedId(page.id);
            }}
            onDragOver={(event) => dragOver(event, page.id)}
            onDrop={(event) => {
              event.preventDefault();
              if (draggedId !== null && drop !== null) {
                reorder(draggedId, dropIndex(ids, draggedId, drop.pageId, drop.isAfter));
              }
              endDrag();
            }}
            onDragEnd={endDrag}
          >
            <button
              type="button"
              className="nn-favorite-open"
              data-favorite-open={page.id}
              aria-current={page.id === props.openPageId ? 'page' : undefined}
              aria-keyshortcuts="Alt+ArrowUp Alt+ArrowDown"
              tabIndex={page.id === tabId ? 0 : -1}
              onFocus={() => setFocusedId(page.id)}
              onClick={() => props.onOpen(page.id)}
              onKeyDown={(event) => handleKeyDown(event, index)}
            >
              <span className="nn-row-glyph">
                <PageGlyph icon={page.icon} />
              </span>
              <span className="nn-page-label">{pageDisplayTitle(page.title)}</span>
            </button>
            <span className="nn-row-actions">
              <Menu
                label="Favorite actions"
                triggerLabel={`Favorite actions for ${pageDisplayTitle(page.title)}`}
                triggerClassName="nn-row-button"
                triggerProps={{ tabIndex: page.id === tabId ? 0 : -1 }}
                trigger={<Icon name="more" />}
                items={[
                  menuItem('up', 'up', 'Move up', () => reorder(page.id, index - 1), {
                    disabled: index === 0,
                  }),
                  menuItem('down', 'down', 'Move down', () => reorder(page.id, index + 1), {
                    disabled: index === pages.length - 1,
                  }),
                  ...pageRowItems(page.id, props.actions).map((item) =>
                    item.id === 'rename' ? { ...item, startsGroup: true } : item,
                  ),
                ]}
              />
            </span>
          </li>
        ))}
      </ul>
      <p className="nn-visually-hidden" role="status">
        {announcement}
      </p>
    </section>
  );
}
