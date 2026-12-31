import { useState } from 'react';
import type { ReactElement } from 'react';
import { commentDrafts, draftKey } from '../../comments/drafts.js';
import type { SendResult } from '../../comments/drafts.js';
import { UNKNOWN_NAME } from '../../comments/mention-text.js';
import type { CommentThread } from '../../comments/types.js';
import { restoreLostFocus } from '../../restore-focus.js';
import { CommentComposer, useDraft } from './comment-composer.js';
import type { ComposerContext } from './comment-composer.js';
import { CommentItem } from './comment-item.js';

export interface ThreadActions {
  readonly remove: (threadId: string, commentId: string) => Promise<SendResult>;
  readonly setResolved: (threadId: string, resolved: boolean) => Promise<SendResult>;
  /** Scrolls to the commented text. */
  readonly showInPage: (threadId: string) => void;
  readonly activate: (threadId: string) => void;
}

export interface ThreadCardProps {
  readonly context: ComposerContext;
  readonly thread: CommentThread;
  readonly userId: string;
  readonly canWrite: boolean;
  readonly isActive: boolean;
  /** The quoted text was looked up and is no longer in the page. */
  readonly isTextGone: boolean;
  readonly actions: ThreadActions;
}

const HEADING = '[data-comments-heading]';

export function threadLabel(thread: CommentThread): string {
  if (thread.anchor === null) return 'Comment thread on the page';
  const { quote } = thread.anchor;
  return `Comment thread on “${quote.length > 60 ? `${quote.slice(0, 60)}…` : quote}”`;
}

export function ThreadCard(props: ThreadCardProps): ReactElement {
  const { context, thread, actions } = props;
  const target = { kind: 'reply', threadId: thread.id } as const;
  const draft = useDraft(context.scope, target);
  const [isReplying, setReplying] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const isResolved = thread.resolvedAt !== null;
  const showsReply = props.canWrite && !isResolved && (isReplying || draft !== undefined);

  const change = (resolved: boolean): void => {
    void actions.setResolved(thread.id, resolved).then((result) => {
      setError(result.ok ? null : result.message.replace('Not sent.', 'Not changed.'));
      // The thread leaves the list that is shown, and the button with it.
      if (result.ok) restoreLostFocus(HEADING);
    });
  };

  return (
    <li>
      <article
        className="nn-thread"
        aria-label={threadLabel(thread)}
        aria-current={props.isActive ? 'true' : undefined}
        data-thread={thread.id}
        tabIndex={-1}
        onFocus={() => actions.activate(thread.id)}
      >
        {thread.anchor === null ? null : props.isTextGone ? (
          <div className="nn-quote" data-state="gone">
            <q>{thread.anchor.quote}</q>
            <p>This text is no longer on the page.</p>
          </div>
        ) : (
          <button
            type="button"
            className="nn-quote"
            title="Show in page"
            onClick={() => actions.showInPage(thread.id)}
          >
            <q>{thread.anchor.quote}</q>
          </button>
        )}
        {thread.resolvedAt === null ? null : (
          <p className="nn-thread-note">
            Resolved by {thread.resolvedBy?.displayName ?? UNKNOWN_NAME}
          </p>
        )}
        <ul className="nn-comment-list">
          {thread.comments.map((comment) => (
            <CommentItem
              key={comment.id}
              context={context}
              threadId={thread.id}
              comment={comment}
              canChange={props.canWrite && comment.author?.userId === props.userId}
              onDelete={async (commentId) => {
                const result = await actions.remove(thread.id, commentId);
                if (result.ok) restoreLostFocus(`[data-thread="${thread.id}"]`, HEADING);
                return result;
              }}
            />
          ))}
        </ul>
        {error === null ? null : (
          <p className="nn-composer-error" role="alert">
            {error}
          </p>
        )}
        {showsReply ? (
          <CommentComposer
            context={context}
            target={target}
            label="Reply"
            submitLabel="Reply"
            autoFocus={isReplying}
            onCancel={() => {
              commentDrafts.discard(draftKey(context.scope, target));
              setReplying(false);
              restoreLostFocus(`[data-thread="${thread.id}"]`);
            }}
            onSent={() => {
              setReplying(false);
              restoreLostFocus(`[data-thread="${thread.id}"]`, HEADING);
            }}
          />
        ) : null}
        {props.canWrite ? (
          <div className="nn-thread-actions">
            {!isResolved && !showsReply ? (
              <button type="button" className="nn-button" onClick={() => setReplying(true)}>
                Reply
              </button>
            ) : null}
            <button type="button" className="nn-button" onClick={() => change(!isResolved)}>
              {isResolved ? 'Reopen' : 'Resolve'}
            </button>
          </div>
        ) : null}
      </article>
    </li>
  );
}
