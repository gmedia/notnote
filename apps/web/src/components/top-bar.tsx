import type { ReactElement, ReactNode, RefObject } from 'react';
import { Icon } from './icons.js';
import { PageMenu } from './page-menu.js';
import type { PageMenuProps } from './page-menu.js';

export interface PageControls extends PageMenuProps {
  readonly shareRef: RefObject<HTMLButtonElement | null>;
  readonly isSharing: boolean;
  readonly onToggleShare: () => void;
}

export interface TopBarProps {
  readonly isSidebarVisible: boolean;
  readonly toggleRef: RefObject<HTMLButtonElement | null>;
  readonly onShowSidebar: () => void;
  readonly isInert: boolean;
  /** `null` unless a page is open. */
  readonly page: PageControls | null;
  /** The editor shows the status of its edits in this element. */
  readonly statusSlotRef: (element: HTMLDivElement | null) => void;
  readonly children: ReactNode;
}

export function TopBar(props: TopBarProps): ReactElement {
  const { page } = props;
  return (
    <div className="nn-topbar" {...(props.isInert ? { inert: true } : {})}>
      {!props.isSidebarVisible ? (
        <button
          ref={props.toggleRef}
          type="button"
          className="nn-icon-button"
          aria-label="Open sidebar"
          aria-controls="nn-sidebar"
          onClick={props.onShowSidebar}
        >
          <Icon name="sidebar" />
        </button>
      ) : null}
      <div className="nn-topbar-place">
        <div className="nn-crumbs">{props.children}</div>
        <div ref={props.statusSlotRef} className="nn-status-slot" />
      </div>
      {page !== null ? (
        <div className="nn-page-controls">
          <button
            ref={page.shareRef}
            type="button"
            className="nn-quiet-button nn-share-trigger"
            aria-haspopup="dialog"
            aria-expanded={page.isSharing}
            aria-controls="nn-share"
            onClick={page.onToggleShare}
          >
            Share
          </button>
          <PageMenu
            editor={page.editor}
            onRename={page.onRename}
            onMove={page.onMove}
            onDelete={page.onDelete}
          />
        </div>
      ) : null}
    </div>
  );
}
