import type { ReactElement } from 'react';
import type { ShellState } from '../shell-state.js';
import type { PageCommands } from '../use-page-commands.js';
import { DeletePageDialog } from './delete-page-dialog.js';
import { MovePageDialog } from './move-page-dialog.js';

/** The dialogs that move and delete a page. A page that leaves the list closes them. */
export function PageDialogs(props: {
  readonly state: ShellState;
  readonly commands: PageCommands;
}): ReactElement {
  const { state, commands } = props;
  const pageById = (pageId: string | null) =>
    state.pages.find((page) => page.id === pageId) ?? null;
  return (
    <>
      <MovePageDialog
        pages={state.pages}
        page={pageById(commands.movingId)}
        onMove={commands.move}
        onClose={commands.closeDialogs}
      />
      <DeletePageDialog
        page={pageById(commands.deletingId)}
        hasSubpages={state.pages.some((page) => page.parentId === commands.deletingId)}
        disabled={state.mutationStatus === 'pending'}
        onDelete={commands.remove}
        onClose={commands.closeDialogs}
      />
    </>
  );
}
