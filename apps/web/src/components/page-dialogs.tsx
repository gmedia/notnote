import type { ReactElement } from 'react';
import type { ShellState } from '../shell-state.js';
import type { PageCommands } from '../use-page-commands.js';
import { MovePageDialog } from './move-page-dialog.js';

/** The dialog that moves a page. A page that leaves the list closes it. */
export function PageDialogs(props: {
  readonly state: ShellState;
  readonly commands: PageCommands;
}): ReactElement {
  const { state, commands } = props;
  return (
    <MovePageDialog
      pages={state.pages}
      page={state.pages.find((page) => page.id === commands.movingId) ?? null}
      onMove={commands.move}
      onClose={commands.closeDialogs}
    />
  );
}
