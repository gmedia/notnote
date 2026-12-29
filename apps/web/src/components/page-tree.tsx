import { useEffect, useRef } from 'react';
import type { KeyboardEvent, ReactElement } from 'react';
import {
  flattenVisiblePages,
  isTreeNavigationKey,
  pageDisplayTitle,
  resolveFocusedId,
} from '../tree-model.js';
import type { VisibleTreeNode } from '../tree-model.js';
import type { PageDto } from '../types.js';

export interface PageTreeProps {
  readonly pages: readonly PageDto[];
  readonly expandedIds: readonly string[];
  readonly focusedId: string | null;
  readonly selectedId: string | null;
  readonly onKeyEvent: (key: string) => void;
  readonly onSelectNode: (pageId: string) => void;
  readonly onToggleNode: (pageId: string) => void;
  readonly onFocusNode: (pageId: string) => void;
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

function renderLevel(
  depth: number,
  cursor: Cursor,
  visible: readonly VisibleTreeNode[],
  props: PageTreeProps,
  effectiveFocusedId: string | null,
): ReactElement[] {
  const elements: ReactElement[] = [];
  while (cursor.index < visible.length) {
    const node = visible[cursor.index];
    if (node === undefined || node.depth < depth) break;
    if (node.depth > depth) break;
    cursor.index += 1;
    const children =
      node.isExpanded && cursor.index < visible.length && visible[cursor.index]?.depth === depth + 1
        ? renderLevel(depth + 1, cursor, visible, props, effectiveFocusedId)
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
        onClick={(event) => {
          event.stopPropagation();
          props.onSelectNode(node.id);
        }}
        onFocus={() => props.onFocusNode(node.id)}
      >
        <div className="nn-treeitem-row" style={{ paddingLeft: `${node.depth * 16}px` }}>
          {node.hasChildren ? (
            <button
              type="button"
              tabIndex={-1}
              aria-label={node.isExpanded ? 'Collapse node' : 'Expand node'}
              onClick={(event) => {
                event.stopPropagation();
                props.onToggleNode(node.id);
              }}
            >
              {node.isExpanded ? '[-]' : '[+]'}
            </button>
          ) : null}
          <span className="nn-page-label">{pageDisplayTitle(node.page.title)}</span>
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
  const items = renderLevel(0, cursor, visible, props, effectiveFocusedId);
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
    if (!isTreeNavigationKey(event.key)) return;
    event.preventDefault();
    keyboardFocusRef.current = true;
    props.onKeyEvent(event.key);
  };

  return (
    <div ref={treeRef} role="tree" aria-label="Pages" onKeyDown={handleKeyDown}>
      {items}
    </div>
  );
}
