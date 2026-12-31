import { useRef } from 'react';
import type { KeyboardEvent, ReactElement } from 'react';
import { moveColumnName } from '../column-order.js';
import type { ViewTabsController } from '../use-view-tabs.js';
import { PLAIN_TAB_ID } from '../view-tabs-model.js';
import { Icon } from './icons.js';
import { Menu } from './menu.js';
import type { MenuItem } from './menu.js';

interface ViewTabsBarProps {
  tabs: ViewTabsController;
  columns: ColumnVisibilityMenuProps['columns'];
  locked: boolean;
}

export function errorAlert(message: string | null) {
  return message === null ? null : (
    <div role="alert" data-testid="saved-view-error" className="nn-form-error">
      {message}
    </div>
  );
}

export function ViewTabsBar({ tabs, locked, columns }: ViewTabsBarProps) {
  const listRef = useRef<HTMLDivElement>(null);
  const busy = locked || tabs.viewsRunning;
  const viewIds = tabs.views.map((view) => view.id);

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.target instanceof Element && event.target.getAttribute('role') !== 'tab') return;
    const buttons = [
      ...(listRef.current?.querySelectorAll<HTMLButtonElement>('[role="tab"]:not(:disabled)') ??
        []),
    ];
    const current = buttons.indexOf(document.activeElement as HTMLButtonElement);
    if (current === -1) return;
    let next: number;
    if (event.key === 'ArrowRight') next = (current + 1) % buttons.length;
    else if (event.key === 'ArrowLeft') next = (current - 1 + buttons.length) % buttons.length;
    else if (event.key === 'Home') next = 0;
    else if (event.key === 'End') next = buttons.length - 1;
    else return;
    event.preventDefault();
    buttons[next]?.focus();
  };

  return (
    <div className="nn-view-tabs-bar" data-testid="view-tabs-bar">
      <div
        ref={listRef}
        role="tablist"
        aria-label="Database views"
        className="nn-view-tablist"
        onKeyDown={handleKeyDown}
      >
        <button
          type="button"
          role="tab"
          aria-selected={tabs.activeTabId === PLAIN_TAB_ID}
          tabIndex={tabs.activeTabId === PLAIN_TAB_ID ? 0 : -1}
          className="nn-view-tab"
          data-testid="view-tab-plain"
          disabled={locked}
          onClick={() => tabs.selectTab(PLAIN_TAB_ID)}
        >
          <span className="nn-view-tab-name">Plain table</span>
        </button>
        {tabs.views.map((view, index) => {
          const isActive = view.id === tabs.activeTabId;
          const move = (dir: 'left' | 'right') => () => tabs.reorderTab(view.id, dir);
          const dialogItem = (action: 'rename' | 'duplicate' | 'delete', label: string) => ({
            id: action,
            label,
            ...(action === 'delete' ? { tone: 'danger' as const } : {}),
            onSelect: () => tabs.openViewDialog(action, view),
          });
          const moveItem = (dir: 'left' | 'right') => ({
            id: `move-${dir}`,
            label: dir === 'left' ? 'Move left' : 'Move right',
            disabled: moveColumnName(viewIds, view.id, dir) === null,
            onSelect: move(dir),
          });
          const items = [
            dialogItem('rename', 'Rename'),
            dialogItem('duplicate', 'Duplicate'),
            moveItem('left'),
            moveItem('right'),
            dialogItem('delete', 'Delete'),
          ];
          return (
            <div
              key={view.id}
              className="nn-view-tab-item"
              data-testid="view-tab-item"
              data-active={isActive ? 'true' : 'false'}
              data-changed={isActive && tabs.dirty ? 'true' : 'false'}
              data-position={index}
            >
              <button
                type="button"
                role="tab"
                aria-selected={isActive}
                tabIndex={isActive ? 0 : -1}
                className="nn-view-tab"
                data-testid="view-tab"
                data-view-id={view.id}
                disabled={locked}
                onClick={() => tabs.selectTab(view.id)}
              >
                <span className="nn-view-tab-name">{view.name}</span>
                {isActive && tabs.dirty ? (
                  <span
                    className="nn-view-tab-dot"
                    data-testid="view-tab-changed"
                    aria-hidden="true"
                  >
                    •
                  </span>
                ) : null}
              </button>
              <Menu
                label={`Options for ${view.name}`}
                triggerLabel={`Options for ${view.name}`}
                triggerClassName="nn-icon-button nn-view-tab-menu"
                trigger={<Icon name="more" />}
                triggerProps={{ 'data-view-menu': view.id, disabled: busy }}
                items={items}
              />
            </div>
          );
        })}
      </div>
      <button
        type="button"
        className="nn-icon-button nn-view-add"
        aria-label="Add view"
        title="Add view"
        data-testid="add-view-button"
        disabled={busy}
        onClick={tabs.openAdd}
      >
        <Icon name="plus" />
      </button>
      {tabs.layout.type === 'table' && tabs.layoutIssue === null ? (
        <ColumnVisibilityMenu tabs={tabs} columns={columns} disabled={busy} />
      ) : null}
      {tabs.activeView !== undefined && tabs.layoutIssue === null ? (
        <div className="nn-view-session-actions">
          <span role="status" data-testid="view-session-status" className="nn-view-session-status">
            {tabs.dirty ? 'Unsaved changes' : 'Saved'}
          </span>
          <button
            type="button"
            className="nn-button"
            data-testid="save-view-everyone"
            disabled={busy}
            onClick={tabs.saveForEveryone}
          >
            Save for everyone
          </button>
          <button
            type="button"
            className="nn-button"
            data-testid="reset-view-button"
            disabled={busy}
            onClick={tabs.resetView}
          >
            Reset
          </button>
        </div>
      ) : null}
      {tabs.dialog === null ? errorAlert(tabs.error) : null}
    </div>
  );
}

interface ColumnVisibilityMenuProps {
  tabs: ViewTabsController;
  columns: readonly { name: string; type: string }[];
  disabled: boolean;
}

function ColumnVisibilityMenu({ tabs, columns, disabled }: ColumnVisibilityMenuProps) {
  const hidden = new Set(tabs.layout.hidden);
  const items = columns
    .filter((column) => column.type !== 'title')
    .map((column) => ({
      id: column.name,
      label: column.name,
      checked: !hidden.has(column.name),
      dataId: column.name,
      onSelect: () => tabs.setColumnHidden(column.name, !hidden.has(column.name)),
    }));
  return (
    <Menu
      label="Columns to show"
      items={items}
      itemRole="menuitemcheckbox"
      keepOpenOnSelect
      trigger="Columns"
      triggerClassName=""
      triggerLabel="Columns"
      triggerProps={{ 'data-testid': 'column-visibility-button', disabled }}
    />
  );
}

export function ViewLayoutIssueNotice({
  reason,
  onOpenPlainTable,
}: {
  reason: string;
  onOpenPlainTable: () => void;
}) {
  return (
    <div
      className="nn-view-issue"
      data-testid="view-layout-issue"
      role="region"
      aria-label="View cannot be shown"
    >
      <p>{reason}</p>
      <button type="button" data-testid="open-plain-table" onClick={onOpenPlainTable}>
        Open plain table
      </button>
    </div>
  );
}
