import type { ReactElement } from 'react';
import { pageDisplayTitle } from '../tree-model.js';
import { timeSince, trashedByName } from '../trash-view.js';
import type { TrashedPageDto } from '../types.js';
import { PageGlyph } from './page-glyph.js';

export function TrashEntry(props: {
  readonly entry: TrashedPageDto;
  readonly now: number;
  readonly isBusy: boolean;
  readonly onRestore: () => void;
  readonly onDelete: () => void;
}): ReactElement {
  const { entry } = props;
  const titleId = `nn-trash-title-${entry.id}`;
  const warningId = `nn-trash-warning-${entry.id}`;
  return (
    <li className="nn-trash-entry" data-trash-id={entry.id}>
      <span className="nn-row-glyph">
        <PageGlyph icon={entry.icon} />
      </span>
      <div className="nn-trash-text">
        <span id={titleId} className="nn-trash-name">
          {pageDisplayTitle(entry.title)}
        </span>
        <span className="nn-trash-meta">
          Deleted by {trashedByName(entry.trashedBy)} ·{' '}
          <time dateTime={entry.trashedAt} title={new Date(entry.trashedAt).toLocaleString()}>
            {timeSince(entry.trashedAt, props.now)}
          </time>
        </span>
        {entry.restoresToRoot ? (
          <span id={warningId} className="nn-trash-warning" data-testid="restores-to-root">
            The page it was in is in the trash too. It comes back at the top level and then follows
            the access of a top level page, so more members may see it.
          </span>
        ) : null}
      </div>
      <div className="nn-trash-actions">
        <button
          type="button"
          className="nn-button"
          aria-describedby={entry.restoresToRoot ? `${titleId} ${warningId}` : titleId}
          disabled={props.isBusy}
          onClick={props.onRestore}
        >
          Restore
        </button>
        <button
          type="button"
          className="nn-button nn-button-quiet-danger"
          aria-describedby={titleId}
          disabled={props.isBusy}
          onClick={props.onDelete}
        >
          Delete permanently
        </button>
      </div>
    </li>
  );
}
