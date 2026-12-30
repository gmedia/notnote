import type { ReactElement } from 'react';
import { Icon } from './icons.js';
import { Modal } from './modal.js';
import { PageSearchPanel } from './page-search-panel.js';

export interface SearchDialogProps {
  readonly isOpen: boolean;
  /** `null` without a workspace; there is nothing to search then. */
  readonly workspaceId: string | null;
  readonly subject: string;
  /** Changes when access to a page ends, so that results that name it are dropped. */
  readonly resetKey: number;
  readonly onSelectPage: (pageId: string) => void;
  readonly onClose: () => void;
}

export function SearchDialog(props: SearchDialogProps): ReactElement {
  return (
    <Modal isOpen={props.isOpen} label="Search" className="nn-palette" onClose={props.onClose}>
      <button
        type="button"
        className="nn-icon-button nn-palette-close"
        aria-label="Close search"
        onClick={props.onClose}
      >
        <Icon name="close" />
      </button>
      {props.workspaceId !== null ? (
        <PageSearchPanel
          key={`search:${props.resetKey}`}
          workspaceId={props.workspaceId}
          subject={props.subject}
          onSelectPage={(pageId) => {
            props.onClose();
            props.onSelectPage(pageId);
          }}
        />
      ) : null}
    </Modal>
  );
}
