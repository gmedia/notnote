import type { ReactElement } from 'react';
import { pageDisplayTitle } from '../tree-model.js';
import type { PageDto } from '../types.js';
import { Modal } from './modal.js';
import { DeletePageForm } from './page-actions.js';

export interface DeletePageDialogProps {
  /** `null` while closed. A page that leaves the list closes the dialog. */
  readonly page: PageDto | null;
  readonly hasSubpages: boolean;
  readonly disabled: boolean;
  readonly onDelete: (pageId: string) => void;
  readonly onClose: () => void;
}

export function DeletePageDialog(props: DeletePageDialogProps): ReactElement {
  const { page } = props;
  return (
    <Modal
      isOpen={page !== null}
      role="alertdialog"
      labelledBy="nn-delete-title"
      className="nn-confirm"
      onClose={props.onClose}
    >
      {page !== null ? (
        <>
          <h2 id="nn-delete-title">Delete “{pageDisplayTitle(page.title)}”?</h2>
          <p>
            {props.hasSubpages
              ? 'This page has pages inside it. Move or delete those first, or the server refuses.'
              : 'The page and its content are removed for everyone in the workspace.'}
          </p>
          <div className="nn-dialog-actions">
            <button type="button" className="nn-button" data-autofocus onClick={props.onClose}>
              Cancel
            </button>
            <DeletePageForm disabled={props.disabled} onDelete={() => props.onDelete(page.id)} />
          </div>
        </>
      ) : null}
    </Modal>
  );
}
