import type { ReactElement, ReactNode, RefObject } from 'react';
import { Icon } from './icons.js';
import { Menu } from './menu.js';

export interface PageControls {
  readonly shareRef: RefObject<HTMLButtonElement | null>;
  readonly isSharing: boolean;
  readonly onToggleShare: () => void;
  readonly onRename: () => void;
  readonly onMove: () => void;
  readonly onDelete: () => void;
}

export interface TopBarProps {
  readonly isSidebarVisible: boolean;
  readonly toggleRef: RefObject<HTMLButtonElement | null>;
  readonly onShowSidebar: () => void;
  readonly isInert: boolean;
  /** `null` unless a page is open. */
  readonly page: PageControls | null;
  readonly children: ReactNode;
}

function pageMenuItem(
  id: string,
  icon: 'pencil' | 'move' | 'trash',
  label: string,
  onSelect: () => void,
) {
  return {
    id,
    label: (
      <>
        <Icon name={icon} />
        {label}
      </>
    ),
    onSelect,
    ...(icon === 'trash' ? { tone: 'danger' as const } : {}),
  };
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
      <div className="nn-crumbs">{props.children}</div>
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
          <Menu
            label="Page options"
            triggerLabel="Page options"
            triggerClassName="nn-icon-button"
            trigger={<Icon name="more" />}
            items={[
              pageMenuItem('rename', 'pencil', 'Rename', page.onRename),
              pageMenuItem('move', 'move', 'Move to…', page.onMove),
              pageMenuItem('delete', 'trash', 'Delete…', page.onDelete),
            ]}
          />
        </div>
      ) : null}
    </div>
  );
}
