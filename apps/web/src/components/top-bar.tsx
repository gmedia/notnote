import type { ReactElement, ReactNode, RefObject } from 'react';
import type { PageExportSource } from '../page-export.js';
import { Icon } from './icons.js';
import { PageExport } from './page-export.js';
import { PageMenu } from './page-menu.js';
import type { PageMenuProps } from './page-menu.js';

export interface PageControls extends Omit<PageMenuProps, 'exports' | 'scopeKey'> {
  /** Another page starts without the export message of the last one. */
  readonly pageKey: string;
  readonly title: string;
  readonly exportSource: PageExportSource | null;
  readonly shareRef: RefObject<HTMLButtonElement | null>;
  readonly isSharing: boolean;
  readonly onToggleShare: () => void;
  /** The button that opens the comments of the page. */
  readonly comments: ReactNode;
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
            type="button"
            className="nn-icon-button nn-favorite-toggle"
            data-favorite={page.isFavorite ? '' : undefined}
            aria-label={page.isFavorite ? 'Remove from favorites' : 'Add to favorites'}
            title={page.isFavorite ? 'Remove from favorites' : 'Add to favorites'}
            onClick={page.onToggleFavorite}
          >
            <Icon name={page.isFavorite ? 'starFilled' : 'star'} />
          </button>
          {page.comments}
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
          <PageExport key={page.pageKey} title={page.title} source={page.exportSource}>
            {(exports) => (
              <PageMenu
                editor={page.editor}
                scopeKey={page.pageKey}
                isFavorite={page.isFavorite}
                onToggleFavorite={page.onToggleFavorite}
                onRename={page.onRename}
                onMove={page.onMove}
                onAddDatabase={page.onAddDatabase}
                onOpenHistory={page.onOpenHistory}
                onTrash={page.onTrash}
                exports={exports}
              />
            )}
          </PageExport>
        </div>
      ) : null}
    </div>
  );
}
