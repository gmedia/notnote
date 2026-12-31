import { Icon } from './icons.js';
import type { IconName } from './icons.js';
import type { MenuItem } from './menu.js';

/** A menu entry with a symbol, as every menu of a page shows it. */
export function menuItem(
  id: string,
  icon: IconName,
  label: string,
  onSelect: () => void,
  extra: Pick<MenuItem, 'disabled' | 'tone' | 'startsGroup'> = {},
): MenuItem {
  return {
    id,
    label: (
      <>
        <Icon name={icon} />
        {label}
      </>
    ),
    onSelect,
    ...extra,
  };
}

/** What can be done with a page from a row of the sidebar. */
export interface PageRowActions {
  readonly createChild: (pageId: string) => void;
  readonly rename: (pageId: string) => void;
  readonly move: (pageId: string) => void;
  readonly trash: (pageId: string) => void;
  readonly isFavorite: (pageId: string) => boolean;
  readonly toggleFavorite: (pageId: string) => void;
}

export function pageRowItems(pageId: string, actions: PageRowActions): readonly MenuItem[] {
  const isFavorite = actions.isFavorite(pageId);
  return [
    menuItem('rename', 'pencil', 'Rename', () => actions.rename(pageId)),
    menuItem('move', 'move', 'Move to…', () => actions.move(pageId)),
    menuItem(
      'favorite',
      isFavorite ? 'starFilled' : 'star',
      isFavorite ? 'Remove from favorites' : 'Add to favorites',
      () => actions.toggleFavorite(pageId),
    ),
    menuItem('trash', 'trash', 'Move to trash', () => actions.trash(pageId), { tone: 'danger' }),
  ];
}
