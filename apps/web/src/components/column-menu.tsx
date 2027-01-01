import type { ReactElement } from 'react';
import type { ColumnMoveDirection } from '../column-order.js';
import type { DatabasePropertyDto } from '../database-client.js';
import { Icon } from './icons.js';
import { Menu } from './menu.js';
import type { MenuItem } from './menu.js';

export interface ColumnMenuActions {
  readonly controlsDisabled: boolean;
  readonly onRename: (name: string) => void;
  readonly onSettings: (name: string) => void;
  readonly onSort: (name: string, order: 'asc' | 'desc') => void;
  readonly onFilter: (name: string) => void;
  readonly onHide: (name: string) => void;
  readonly onMove: (name: string, direction: ColumnMoveDirection) => void;
  readonly onDelete: (name: string) => void;
}

export interface ColumnMenuProps {
  readonly column: DatabasePropertyDto;
  readonly index: number;
  readonly count: number;
  readonly busy: boolean;
  readonly tabIndex: number;
  readonly actions: ColumnMenuActions;
}

export function ColumnMenu({
  column,
  index,
  count,
  busy,
  tabIndex,
  actions,
}: ColumnMenuProps): ReactElement {
  const name = column.name;
  const isTitle = column.type === 'title';
  const items: MenuItem[] = [
    {
      id: 'rename',
      label: 'Rename',
      dataId: 'rename',
      disabled: busy,
      onSelect: () => actions.onRename(name),
    },
    {
      id: 'settings',
      label: 'Settings',
      dataId: 'settings',
      disabled: busy,
      onSelect: () => actions.onSettings(name),
    },
    {
      id: 'sort-asc',
      label: 'Sort ascending',
      dataId: 'sort-asc',
      startsGroup: true,
      disabled: busy || actions.controlsDisabled,
      onSelect: () => actions.onSort(name, 'asc'),
    },
    {
      id: 'sort-desc',
      label: 'Sort descending',
      dataId: 'sort-desc',
      disabled: busy || actions.controlsDisabled,
      onSelect: () => actions.onSort(name, 'desc'),
    },
    {
      id: 'filter',
      label: 'Filter',
      dataId: 'filter',
      disabled: busy || actions.controlsDisabled,
      onSelect: () => actions.onFilter(name),
    },
    ...(isTitle
      ? []
      : [
          {
            id: 'hide',
            label: 'Hide column',
            dataId: 'hide',
            disabled: busy,
            onSelect: () => actions.onHide(name),
          } satisfies MenuItem,
        ]),
    {
      id: 'move-left',
      label: 'Move left',
      dataId: 'move-left',
      startsGroup: true,
      disabled: busy || index === 0,
      onSelect: () => actions.onMove(name, 'left'),
    },
    {
      id: 'move-right',
      label: 'Move right',
      dataId: 'move-right',
      disabled: busy || index === count - 1,
      onSelect: () => actions.onMove(name, 'right'),
    },
    {
      id: 'delete',
      label: 'Delete',
      dataId: 'delete',
      tone: 'danger',
      startsGroup: true,
      disabled: busy || isTitle,
      onSelect: () => actions.onDelete(name),
    },
  ];
  return (
    <Menu
      label={`Options for column ${name}`}
      triggerLabel={`Options for column ${name}`}
      triggerClassName="nn-icon-button nn-column-menu-trigger"
      trigger={<Icon name="more" />}
      triggerProps={{ 'data-column-menu': name, tabIndex, disabled: busy }}
      items={items}
    />
  );
}
