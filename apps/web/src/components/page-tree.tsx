import { useEffect, useRef, useState } from 'react';
import type { KeyboardEvent, ReactElement } from 'react';
import {
  flattenVisiblePages,
  isTreeNavigationKey,
  pageDisplayTitle,
  resolveFocusedId,
} from '../tree-model.js';
import type { VisibleTreeNode } from '../tree-model.js';
import type { PageDto } from '../types.js';
import { Icon } from './icons.js';
import { Menu } from './menu.js';

export interface PageTreeActions {
  readonly createChild: (pageId: string) => void;
  readonly rename: (pageId: string) => void;
  readonly move: (pageId: string) => void;
  readonly remove: (pageId: string) => void;
}

export interface PageTreeProps {
  readonly pages: readonly PageDto[];
  readonly expandedIds: readonly string[];
  readonly focusedId: string | null;
  readonly selectedId: string | null;
  readonly onKeyEvent: (key: string) => void;
  readonly onSelectNode: (pageId: string) => void;
  readonly onToggleNode: (pageId: string) => void;
  readonly onFocusNode: (pageId: string) => void;
  /** Without actions the rows have no buttons. */
  readonly actions?: PageTreeActions;
}

interface Cursor {
  index: number;
}

interface FocusableTreeItem {
  readonly dataset: { readonly pageId?: string | undefined };
  focus(): void;
}

interface TreeItemContainer {
  querySelectorAll(selectors: string): ArrayLike<FocusableTreeItem>;
}

export function focusTreeItem(container: TreeItemContainer, pageId: string): boolean {
  for (const item of Array.from(container.querySelectorAll('[role="treeitem"]'))) {
    if (item.dataset.pageId === pageId) {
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
  readonly actions: PageTreeActions;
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
        items={[
          {
            id: 'rename',
            label: (
              <>
                <Icon name="pencil" />
                Rename
              </>
            ),
            onSelect: () => actions.rename(pageId),
          },
          {
            id: 'move',
            label: (
              <>
                <Icon name="move" />
                Move to…
              </>
            ),
            onSelect: () => actions.move(pageId),
          },
          {
            id: 'delete',
            tone: 'danger',
            label: (
              <>
                <Icon name="trash" />
                Delete…
              </>
            ),
            onSelect: () => actions.remove(pageId),
          },
        ]}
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
              tabIndex={-1}
              aria-label={node.isExpanded ? 'Collapse node' : 'Expand node'}
              onClick={(event) => {
                event.stopPropagation();
                props.onToggleNode(node.id);
              }}
            >
              <Icon name="chevronRight" />
            </button>
          ) : (
            <span className="nn-row-glyph">
              <Icon name="page" />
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
  const visible = flattenVisiblePages(props.pages, props.expandedIds);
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
    const pageId = (event.target as HTMLElement).dataset['pageId'];
    if (pageId === undefined) return;
    if (event.key === 'ContextMenu' || (event.key === 'F10' && event.shiftKey)) {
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
