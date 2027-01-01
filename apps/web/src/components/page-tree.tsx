import { useEffect, useRef, useState } from 'react';
import type { KeyboardEvent, ReactElement } from 'react';
import {
  flattenVisiblePages,
  isTreeNavigationKey,
  pageDisplayTitle,
  resolveFocusedId,
} from '../tree-model.js';
import type { PlacedDatabase, VisibleDatabaseNode, VisibleTreeNode } from '../tree-model.js';
import type { PageDto } from '../types.js';
import { Icon } from './icons.js';
import { Menu } from './menu.js';
import { PageGlyph } from './page-glyph.js';
import { pageRowItems } from './page-menu-items.js';
import type { PageRowActions } from './page-menu-items.js';

export interface PageTreeProps {
  readonly pages: readonly PageDto[];
  readonly expandedIds: readonly string[];
  readonly focusedId: string | null;
  /** The open page, or the data source ID of the open database. */
  readonly selectedId: string | null;
  readonly onKeyEvent: (key: string) => void;
  readonly onSelectNode: (pageId: string) => void;
  readonly onToggleNode: (pageId: string) => void;
  readonly onFocusNode: (pageId: string) => void;
  /** Without actions the rows have no buttons. */
  readonly actions?: PageRowActions;
  readonly databases?: readonly PlacedDatabase[];
  readonly onOpenDatabase?: (dataSourceId: string) => void;
  readonly onFocusDatabase?: (dataSourceId: string) => void;
}

interface Cursor {
  index: number;
}

interface FocusableTreeItem {
  readonly dataset: {
    readonly pageId?: string | undefined;
    readonly dataSourceId?: string | undefined;
  };
  focus(): void;
}

interface TreeItemContainer {
  querySelectorAll(selectors: string): ArrayLike<FocusableTreeItem>;
}

/** `id` is the ID of a page or the data source ID of a database. */
export function focusTreeItem(container: TreeItemContainer, id: string): boolean {
  for (const item of Array.from(container.querySelectorAll('[role="treeitem"]'))) {
    if ((item.dataset.pageId ?? item.dataset.dataSourceId) === id) {
      item.focus();
      return true;
    }
  }
  return false;
}

interface MenuOpening {
  readonly pageId: string;
  readonly count: number;
}

function RowActions(props: {
  readonly pageId: string;
  readonly actions: PageRowActions;
  readonly isFocusRow: boolean;
  readonly openRequest: number;
}): ReactElement {
  const { pageId, actions } = props;
  const tabIndex = props.isFocusRow ? 0 : -1;
  const labelId = `treeitem-label-${pageId}`;
  return (
    <span className="nn-row-actions" onClick={(event) => event.stopPropagation()}>
      <Menu
        label="Page actions"
        triggerLabel="Page actions"
        triggerDescribedBy={labelId}
        triggerClassName="nn-row-button"
        triggerProps={{ tabIndex }}
        openRequest={props.openRequest}
        trigger={<Icon name="more" />}
        items={pageRowItems(pageId, actions)}
      />
      <button
        type="button"
        className="nn-row-button"
        tabIndex={tabIndex}
        aria-label="New page inside"
        aria-describedby={labelId}
        onClick={() => actions.createChild(pageId)}
      >
        <Icon name="plus" />
      </button>
    </span>
  );
}

const isMenuKey = (event: KeyboardEvent): boolean =>
  event.key === 'ContextMenu' || (event.key === 'F10' && event.shiftKey);

/** A database inside a page. What can be done with a page from its row does not apply to it. */
function DatabaseTreeItem(props: {
  readonly node: VisibleDatabaseNode;
  readonly isFocusRow: boolean;
  readonly isSelected: boolean;
  readonly onOpen: ((dataSourceId: string) => void) | undefined;
  readonly onFocus: ((dataSourceId: string) => void) | undefined;
}): ReactElement {
  const { id, database, depth } = props.node;
  return (
    <div
      role="treeitem"
      id={`treeitem-${id}`}
      data-data-source-id={id}
      data-kind="database"
      tabIndex={props.isFocusRow ? 0 : -1}
      aria-selected={props.isSelected}
      aria-labelledby={`treeitem-label-${id}`}
      aria-description="Database"
      onClick={(event) => {
        event.stopPropagation();
        props.onOpen?.(id);
      }}
      onFocus={() => props.onFocus?.(id)}
    >
      <div className="nn-treeitem-row" style={{ paddingLeft: `${depth * 14 + 8}px` }}>
        <span className="nn-row-glyph">
          <Icon name="database" />
        </span>
        <span className="nn-page-label" id={`treeitem-label-${id}`}>
          {pageDisplayTitle(database.title)}
        </span>
      </div>
    </div>
  );
}

function renderLevel(
  depth: number,
  cursor: Cursor,
  visible: readonly VisibleTreeNode[],
  props: PageTreeProps,
  effectiveFocusedId: string | null,
  menu: MenuOpening | null,
): ReactElement[] {
  const elements: ReactElement[] = [];
  while (cursor.index < visible.length) {
    const node = visible[cursor.index];
    if (node === undefined || node.depth < depth) break;
    if (node.depth > depth) break;
    cursor.index += 1;
    if (node.kind === 'database') {
      elements.push(
        <DatabaseTreeItem
          key={node.id}
          node={node}
          isFocusRow={node.id === effectiveFocusedId}
          isSelected={node.id === props.selectedId}
          onOpen={props.onOpenDatabase}
          onFocus={props.onFocusDatabase}
        />,
      );
      continue;
    }
    const children =
      node.isExpanded && cursor.index < visible.length && visible[cursor.index]?.depth === depth + 1
        ? renderLevel(depth + 1, cursor, visible, props, effectiveFocusedId, menu)
        : [];
    elements.push(
      <div
        key={node.id}
        role="treeitem"
        id={`treeitem-${node.id}`}
        data-page-id={node.id}
        data-kind={node.page.kind}
        tabIndex={node.id === effectiveFocusedId ? 0 : -1}
        aria-selected={node.id === props.selectedId}
        aria-expanded={node.hasChildren ? node.isExpanded : undefined}
        aria-labelledby={`treeitem-label-${node.id}`}
        onClick={(event) => {
          event.stopPropagation();
          props.onSelectNode(node.id);
        }}
        onFocus={(event) => {
          // Focus of a child row bubbles through its parents; only the own row counts.
          const row = (event.target as HTMLElement).closest('[role="treeitem"]');
          if (row === event.currentTarget) props.onFocusNode(node.id);
        }}
      >
        <div className="nn-treeitem-row" style={{ paddingLeft: `${node.depth * 14 + 8}px` }}>
          {node.hasChildren ? (
            <button
              type="button"
              className="nn-row-button nn-row-toggle"
              data-has-icon={node.page.icon ? '' : undefined}
              tabIndex={-1}
              aria-label={node.isExpanded ? 'Collapse node' : 'Expand node'}
              onClick={(event) => {
                event.stopPropagation();
                props.onToggleNode(node.id);
              }}
            >
              {node.page.icon ? <PageGlyph icon={node.page.icon} /> : null}
              <Icon name="chevronRight" />
            </button>
          ) : (
            <span className="nn-row-glyph">
              <PageGlyph icon={node.page.icon} />
            </span>
          )}
          <span className="nn-page-label" id={`treeitem-label-${node.id}`}>
            {pageDisplayTitle(node.page.title)}
          </span>
          {props.actions !== undefined ? (
            <RowActions
              pageId={node.id}
              actions={props.actions}
              isFocusRow={node.id === effectiveFocusedId}
              openRequest={menu?.pageId === node.id ? menu.count : 0}
            />
          ) : null}
        </div>
        {children.length > 0 ? <div role="group">{children}</div> : null}
      </div>,
    );
  }
  return elements;
}

export function PageTree(props: PageTreeProps) {
  const visible = flattenVisiblePages(props.pages, props.expandedIds, props.databases);
  const effectiveFocusedId = resolveFocusedId(visible, props.focusedId);
  const cursor: Cursor = { index: 0 };
  const [menu, setMenu] = useState<MenuOpening | null>(null);
  const items = renderLevel(0, cursor, visible, props, effectiveFocusedId, menu);
  const treeRef = useRef<HTMLDivElement>(null);
  const keyboardFocusRef = useRef(false);

  useEffect(() => {
    if (!keyboardFocusRef.current) return;
    keyboardFocusRef.current = false;
    if (effectiveFocusedId === null) return;
    const root = treeRef.current;
    if (root !== null && root.contains(document.activeElement)) {
      focusTreeItem(root, effectiveFocusedId);
    }
  });

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    // Buttons of a row handle their own keys.
    const { pageId, dataSourceId } = (event.target as HTMLElement).dataset;
    if (pageId === undefined && dataSourceId === undefined) return;
    if (dataSourceId !== undefined && event.key === 'Enter') {
      event.preventDefault();
      props.onOpenDatabase?.(dataSourceId);
      return;
    }
    if (pageId !== undefined && isMenuKey(event)) {
      event.preventDefault();
      setMenu((previous) => ({ pageId, count: (previous?.count ?? 0) + 1 }));
      return;
    }
    if (!isTreeNavigationKey(event.key)) return;
    event.preventDefault();
    keyboardFocusRef.current = true;
    props.onKeyEvent(event.key);
  };

  return (
    <div ref={treeRef} role="tree" aria-label="Pages" className="nn-tree" onKeyDown={handleKeyDown}>
      {items}
    </div>
  );
}
