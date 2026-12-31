import { useEffect, useSyncExternalStore } from 'react';
import type { ReactElement } from 'react';
import type { Inbox } from '../comments/inbox.js';
import type { InboxEntry } from '../comments/types.js';
import { restoreLostFocus } from '../restore-focus.js';
import { pageDisplayTitle } from '../tree-model.js';
import { Avatar, CommentParts, When, authorName } from './comments/comment-body.js';
import { Icon } from './icons.js';
import { Modal } from './modal.js';
import { PageGlyph } from './page-glyph.js';

export interface InboxDialogProps {
  readonly inbox: Inbox;
  readonly isOpen: boolean;
  readonly onOpenEntry: (entry: InboxEntry) => void;
  readonly onClose: () => void;
}

function Entry(props: {
  readonly entry: InboxEntry;
  readonly onOpen: () => void;
  readonly onRead: () => void;
}): ReactElement {
  const { entry } = props;
  const name = authorName(entry.comment);
  const isUnread = entry.readAt === null;
  return (
    <li className="nn-inbox-entry" data-unread={isUnread ? '' : undefined}>
      <button type="button" className="nn-inbox-open" onClick={props.onOpen}>
        <Avatar name={name} />
        <span className="nn-inbox-text">
          <span>
            {isUnread ? <span className="nn-visually-hidden">Unread: </span> : null}
            <strong>{name}</strong> {entry.kind === 'mention' ? 'mentioned you in ' : 'replied in '}
            <PageGlyph icon={entry.page.icon} />
            <strong>{pageDisplayTitle(entry.page.title)}</strong>
          </span>
          <CommentParts comment={entry.comment} />
          <span className="nn-muted">
            <When iso={entry.createdAt} />
          </span>
        </span>
      </button>
      {isUnread ? (
        <button
          type="button"
          className="nn-icon-button"
          aria-label={`Mark as read: ${name} in ${pageDisplayTitle(entry.page.title)}`}
          title="Mark as read"
          onClick={props.onRead}
        >
          <Icon name="check" />
        </button>
      ) : null}
    </li>
  );
}

export function InboxDialog(props: InboxDialogProps): ReactElement {
  const { inbox, isOpen } = props;
  const state = useSyncExternalStore(inbox.subscribe, inbox.getState, inbox.getState);

  useEffect(() => inbox.setOpen(isOpen), [inbox, isOpen]);

  return (
    <Modal isOpen={isOpen} onClose={props.onClose} labelledBy="nn-inbox-title" className="nn-inbox">
      <div className="nn-modal-header">
        <h2 id="nn-inbox-title" tabIndex={-1} data-autofocus="">
          Inbox
        </h2>
        <button
          type="button"
          className="nn-button"
          disabled={state.unread === 0}
          onClick={() => {
            void inbox.markAllRead();
            restoreLostFocus('#nn-inbox-title');
          }}
        >
          Mark all as read
        </button>
        <button
          type="button"
          className="nn-icon-button"
          aria-label="Close inbox"
          onClick={props.onClose}
        >
          <Icon name="close" />
        </button>
      </div>
      {state.error === null ? null : (
        <p className="nn-comments-note" role="alert">
          {state.error}
        </p>
      )}
      {state.changeError === null ? null : (
        <p className="nn-comments-note" role="alert">
          {state.changeError}
        </p>
      )}
      {!isOpen ? null : state.entries === null ? (
        <p className="nn-comments-note" role="status">
          Loading the inbox…
        </p>
      ) : state.entries.length === 0 ? (
        <p className="nn-comments-note">
          Nothing yet. Mentions and replies to your comments appear here.
        </p>
      ) : (
        <ul className="nn-inbox-list">
          {state.entries.map((entry) => (
            <Entry
              key={entry.id}
              entry={entry}
              onOpen={() => props.onOpenEntry(entry)}
              onRead={() => {
                void inbox.markRead(entry.id);
                restoreLostFocus('#nn-inbox-title');
              }}
            />
          ))}
        </ul>
      )}
      {isOpen && state.entries !== null && state.nextCursor !== null ? (
        <button type="button" className="nn-button" onClick={() => void inbox.loadMore()}>
          Load more
        </button>
      ) : null}
    </Modal>
  );
}
