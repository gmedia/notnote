import { useEffect, useRef } from 'react';
import type { ReactElement, ReactNode } from 'react';
import { Icon } from './icons.js';

export interface SidebarProps {
  readonly isVisible: boolean;
  readonly isDrawer: boolean;
  readonly onHide: () => void;
  /** `null` without a workspace, because there is nothing to search then. */
  readonly onSearch: (() => void) | null;
  readonly onSettings: () => void;
  /** `null` without a workspace. */
  readonly onInbox: (() => void) | null;
  readonly unreadCount: number;
  /** `null` without a workspace. */
  readonly onTrash: (() => void) | null;
  readonly switcher: ReactNode;
  readonly children: ReactNode;
}

const SEARCH_KEYS =
  typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.userAgent) ? '⌘K' : 'Ctrl K';

export function Sidebar(props: SidebarProps): ReactElement {
  const ref = useRef<HTMLElement>(null);

  const wasVisibleRef = useRef(props.isVisible);

  // The button that opened the sidebar is gone, so the focus moves into it.
  useEffect(() => {
    const isOpening = props.isVisible && !wasVisibleRef.current;
    wasVisibleRef.current = props.isVisible;
    if (isOpening) ref.current?.querySelector<HTMLElement>('button')?.focus();
  }, [props.isVisible]);

  return (
    <>
      <aside
        ref={ref}
        id="nn-sidebar"
        className="nn-sidebar"
        aria-label="Sidebar"
        onKeyDown={(event) => {
          if (event.key !== 'Escape' || !props.isDrawer || event.defaultPrevented) return;
          props.onHide();
        }}
      >
        <div className="nn-brand">
          <span className="nn-brand-mark" aria-hidden="true">
            N
          </span>
          <h1>NotNote</h1>
          <button
            type="button"
            className="nn-icon-button"
            aria-label="Close sidebar"
            onClick={props.onHide}
          >
            <Icon name="sidebar" />
          </button>
        </div>
        {props.switcher}
        <nav aria-label="Workspace tools" className="nn-tools">
          {props.onSearch !== null ? (
            <button
              type="button"
              className="nn-nav-row"
              aria-label="Search"
              aria-keyshortcuts="Control+K Meta+K"
              onClick={props.onSearch}
            >
              <Icon name="search" />
              <span className="nn-page-label">Search</span>
              <kbd aria-hidden="true">{SEARCH_KEYS}</kbd>
            </button>
          ) : null}
          {props.onInbox !== null ? (
            <button
              type="button"
              className="nn-nav-row"
              aria-haspopup="dialog"
              aria-label={props.unreadCount === 0 ? 'Inbox' : `Inbox, ${props.unreadCount} unread`}
              data-testid="open-inbox"
              onClick={props.onInbox}
            >
              <Icon name="inbox" />
              <span className="nn-page-label">Inbox</span>
              {props.unreadCount === 0 ? null : (
                <span className="nn-count" aria-hidden="true">
                  {props.unreadCount > 99 ? '99+' : props.unreadCount}
                </span>
              )}
            </button>
          ) : null}
          <button type="button" className="nn-nav-row" onClick={props.onSettings}>
            <Icon name="settings" />
            <span className="nn-page-label">Settings &amp; import</span>
          </button>
          {props.onTrash !== null ? (
            <button
              type="button"
              className="nn-nav-row"
              aria-haspopup="dialog"
              data-testid="open-trash"
              onClick={props.onTrash}
            >
              <Icon name="trash" />
              <span className="nn-page-label">Trash</span>
            </button>
          ) : null}
        </nav>
        <div className="nn-sidebar-scroll">{props.children}</div>
      </aside>
      {props.isDrawer && props.isVisible ? (
        <div className="nn-backdrop" aria-hidden="true" onClick={props.onHide} />
      ) : null}
    </>
  );
}
