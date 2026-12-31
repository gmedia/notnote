import { useState } from 'react';
import type { ReactElement } from 'react';
import { commentDrafts, draftKey } from '../../comments/drafts.js';
import type { DraftTarget, SendResult } from '../../comments/drafts.js';
import { fromParts } from '../../comments/mention-text.js';
import type { Comment } from '../../comments/types.js';
import { restoreLostFocus } from '../../restore-focus.js';
import { ConfirmButton } from '../confirm-button.js';
import { Avatar, CommentParts, When, authorName } from './comment-body.js';
import { CommentComposer, useDraft } from './comment-composer.js';
import type { ComposerContext } from './comment-composer.js';

export interface CommentItemProps {
  readonly context: ComposerContext;
  readonly threadId: string;
  readonly comment: Comment;
  /** Own comment, and the user may still write. */
  readonly canChange: boolean;
  readonly onDelete: (commentId: string) => Promise<SendResult>;
}

export function CommentItem(props: CommentItemProps): ReactElement {
  const { context, comment } = props;
  const target: DraftTarget = { kind: 'edit', threadId: props.threadId, commentId: comment.id };
  const draft = useDraft(context.scope, target);
  const [isEditing, setEditing] = useState(false);
  const [isConfirming, setConfirming] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (comment.deleted) {
    return <li className="nn-comment nn-muted">This comment was deleted.</li>;
  }
  const name = authorName(comment);
  const showsField = props.canChange && (isEditing || draft !== undefined);
  const endEditing = (): void => {
    setEditing(false);
    restoreLostFocus(`[data-thread="${props.threadId}"]`);
  };
  const remove = (): void => {
    setConfirming(false);
    void props.onDelete(comment.id).then((result) => {
      setError(result.ok ? null : result.message.replace('Not sent.', 'Not deleted.'));
    });
  };

  return (
    <li className="nn-comment">
      <Avatar name={name} />
      <div className="nn-comment-main">
        <p className="nn-comment-head">
          <strong>{name}</strong> <When iso={comment.createdAt} />
          {comment.editedAt === null ? null : <span> (edited)</span>}
        </p>
        {showsField ? (
          <CommentComposer
            context={context}
            target={target}
            label="Edit comment"
            submitLabel="Save"
            initial={fromParts(comment.parts)}
            autoFocus={isEditing}
            onCancel={() => {
              commentDrafts.discard(draftKey(context.scope, target));
              endEditing();
            }}
            onSent={endEditing}
          />
        ) : (
          <CommentParts comment={comment} />
        )}
        {error === null ? null : (
          <p className="nn-composer-error" role="alert">
            {error}
          </p>
        )}
        {props.canChange && !showsField ? (
          <div className="nn-comment-actions">
            {isConfirming ? (
              <>
                <button
                  key="keep"
                  type="button"
                  className="nn-link-button"
                  autoFocus
                  onClick={() => {
                    setConfirming(false);
                    restoreLostFocus(`[data-thread="${props.threadId}"]`);
                  }}
                >
                  Keep
                </button>
                <ConfirmButton className="nn-link-button nn-danger" onConfirm={remove}>
                  Confirm delete
                </ConfirmButton>
              </>
            ) : (
              <>
                <button type="button" className="nn-link-button" onClick={() => setEditing(true)}>
                  Edit
                </button>
                <button
                  type="button"
                  className="nn-link-button"
                  onClick={() => setConfirming(true)}
                >
                  Delete
                </button>
              </>
            )}
          </div>
        ) : null}
      </div>
    </li>
  );
}
