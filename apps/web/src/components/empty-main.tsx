import type { ReactElement } from 'react';
import type { ShellState } from '../shell-state.js';
import { MarkdownImportPrompt } from './markdown-import-prompt.js';

export interface EmptyMainProps {
  readonly state: ShellState;
  readonly isSidebarVisible: boolean;
  readonly isCreating: boolean;
  readonly onNewPage: () => void;
  readonly onNewWorkspace: () => void;
  readonly onImportMarkdown?: () => void;
}

/** What the page area says while no page is open. */
export function EmptyMain(props: EmptyMainProps): ReactElement | null {
  const { state } = props;
  if (state.selectedWorkspaceId === null) {
    if (state.workspacesStatus !== 'ready') {
      return props.isSidebarVisible ? null : (
        <p className="nn-empty-state nn-muted">Open the sidebar to see your workspaces.</p>
      );
    }
    return (
      <div className="nn-empty-state">
        <p data-state="no-workspace">Select a workspace to see its pages</p>
        {state.workspaces.length === 0 ? (
          <button type="button" className="nn-button" onClick={props.onNewWorkspace}>
            Create a workspace
          </button>
        ) : null}
      </div>
    );
  }
  if (state.pagesStatus === 'idle') {
    return (
      <div className="nn-empty-state">
        <p data-state="no-workspace">Select a workspace to see its pages</p>
      </div>
    );
  }
  if (state.pagesStatus !== 'ready') {
    if (props.isSidebarVisible) return null;
    return (
      <p className="nn-empty-state nn-muted">
        {state.pagesStatus === 'loading'
          ? 'Loading pages...'
          : 'Pages could not be loaded. Open the sidebar to retry.'}
      </p>
    );
  }
  return (
    <div className="nn-empty-state">
      <h2>{state.pages.length === 0 ? 'A blank workspace' : 'Nothing open'}</h2>
      <p className="nn-muted">
        {state.pages.length === 0
          ? 'Write your first page.'
          : 'Choose a page in the sidebar, or press Ctrl K to search.'}
      </p>
      <button
        type="button"
        className="nn-button nn-button-primary"
        disabled={props.isCreating}
        onClick={props.onNewPage}
      >
        Create a page
      </button>
      {props.onImportMarkdown === undefined ? null : (
        <MarkdownImportPrompt variant="empty-state" onOpen={props.onImportMarkdown} />
      )}
    </div>
  );
}
