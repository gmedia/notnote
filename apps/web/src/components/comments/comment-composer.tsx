import { useEffect, useId, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import type { KeyboardEvent, ReactElement, ReactNode } from 'react';
import { commentDrafts, draftKey } from '../../comments/drafts.js';
import type { DraftScope, DraftTarget, SendResult, CommentDraft } from '../../comments/drafts.js';
import {
  EMPTY_TEXT,
  changeText,
  insertMention,
  mentionQueryAt,
  sendProblem,
} from '../../comments/mention-text.js';
import type { MentionText } from '../../comments/mention-text.js';
import type { Member } from '../../comments/types.js';
import { nextListIndex } from '../../list-keys.js';

/** What the composers of one page need from its comments. */
export interface ComposerContext {
  readonly scope: DraftScope;
  readonly members: readonly Member[] | null;
  readonly loadMembers: () => void;
  readonly send: (draft: CommentDraft) => Promise<SendResult>;
}

export interface CommentComposerProps {
  readonly context: ComposerContext;
  readonly target: DraftTarget;
  readonly label: string;
  readonly submitLabel: string;
  /** The text of the comment that is being edited. */
  readonly initial?: MentionText;
  readonly autoFocus?: boolean;
  /** Closes the field and gives the text up. Escape only does so while nothing was typed. */
  readonly onCancel?: () => void;
  readonly onSent?: () => void;
  readonly children?: ReactNode;
}

const MAX_SUGGESTIONS = 8;

export function useDraft(scope: DraftScope, target: DraftTarget): CommentDraft | undefined {
  const key = draftKey(scope, target);
  return useSyncExternalStore(
    commentDrafts.subscribe,
    () => commentDrafts.get(key),
    () => commentDrafts.get(key),
  );
}

export function CommentComposer(props: CommentComposerProps): ReactElement {
  const { context, target } = props;
  const draft = useDraft(context.scope, target);
  const value = draft?.value ?? props.initial ?? EMPTY_TEXT;
  const fieldRef = useRef<HTMLTextAreaElement>(null);
  const caretRef = useRef<number | null>(null);
  const [caret, setCaret] = useState(0);
  const [isFocused, setFocused] = useState(false);
  const [choice, setChoice] = useState(0);
  const [dismissed, setDismissed] = useState<number | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const listId = useId();
  const errorId = useId();

  const query = isFocused ? mentionQueryAt(value, caret) : null;
  const wanted = query?.query.toLocaleLowerCase() ?? '';
  const suggestions =
    query === null || query.start === dismissed
      ? []
      : (context.members ?? [])
          .filter((member) => member.displayName.toLocaleLowerCase().includes(wanted))
          .slice(0, MAX_SUGGESTIONS);
  /** `Enter` would send the typed `@name` as plain text, although a name may be about to appear. */
  const isLoadingMembers = query !== null && query.start !== dismissed && context.members === null;
  const active = Math.min(choice, suggestions.length - 1);
  const isAsking = query !== null;

  useEffect(() => {
    if (isAsking) context.loadMembers();
  }, [isAsking]);

  useEffect(() => setChoice(0), [wanted]);

  useEffect(() => {
    if (props.autoFocus !== true) return;
    const field = fieldRef.current;
    field?.focus();
    field?.setSelectionRange(field.value.length, field.value.length);
  }, []);

  useLayoutEffect(() => {
    if (caretRef.current === null) return;
    fieldRef.current?.setSelectionRange(caretRef.current, caretRef.current);
    caretRef.current = null;
  });

  const write = (next: MentionText): void => {
    setProblem(null);
    commentDrafts.write(context.scope, target, next);
  };

  const pick = (member: Member): void => {
    if (query === null) return;
    const inserted = insertMention(value, query, member);
    caretRef.current = inserted.caret;
    setCaret(inserted.caret);
    write(inserted.value);
    fieldRef.current?.focus();
  };

  const submit = (): void => {
    if (draft?.isSending) return;
    // An edit that changed nothing has no draft and nothing to send.
    if (draft === undefined && props.initial !== undefined) {
      props.onSent?.();
      return;
    }
    const found = sendProblem(value);
    setProblem(found);
    if (found !== null) return;
    // The button is disabled while it sends, which would drop the focus on the page.
    fieldRef.current?.focus();
    const key = draftKey(context.scope, target);
    void commentDrafts.send(key, context.send).then((isSent) => {
      if (isSent) props.onSent?.();
    });
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>): void => {
    if (event.nativeEvent.isComposing) return;
    if (suggestions.length > 0) {
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault();
        setChoice(nextListIndex(event.key, active, suggestions.length) ?? active);
        return;
      }
      const member = suggestions[active];
      if ((event.key === 'Enter' || event.key === 'Tab') && !event.shiftKey && member) {
        event.preventDefault();
        pick(member);
        return;
      }
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        setDismissed(query?.start ?? null);
        return;
      }
    }
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault();
      if (!isLoadingMembers) submit();
    } else if (event.key === 'Escape' && props.onCancel !== undefined && draft === undefined) {
      // Typed text is never given up by Escape; the panel closes then and keeps it.
      event.preventDefault();
      event.stopPropagation();
      props.onCancel();
    }
  };

  const error = problem ?? draft?.error ?? null;
  const isSending = draft?.isSending === true;
  return (
    <form
      className="nn-composer"
      aria-label={props.label}
      onSubmit={(event) => {
        event.preventDefault();
        submit();
      }}
    >
      {props.children}
      <textarea
        ref={fieldRef}
        rows={2}
        aria-label={props.label}
        placeholder={`${props.label}… @ mentions a member`}
        aria-autocomplete="list"
        aria-controls={suggestions.length > 0 ? listId : undefined}
        aria-activedescendant={suggestions.length > 0 ? `${listId}-${active}` : undefined}
        aria-describedby={error === null ? undefined : errorId}
        value={value.text}
        onChange={(event) => {
          setCaret(event.currentTarget.selectionStart);
          setDismissed(null);
          write(changeText(value, event.currentTarget.value));
        }}
        onSelect={(event) => setCaret(event.currentTarget.selectionStart)}
        onFocus={() => setFocused(true)}
        onBlur={() => setFocused(false)}
        onKeyDown={handleKeyDown}
      />
      {suggestions.length > 0 ? (
        <ul id={listId} className="nn-mention-list" role="listbox" aria-label="Members">
          {suggestions.map((member, index) => (
            <li
              key={member.userId}
              id={`${listId}-${index}`}
              role="option"
              aria-selected={index === active}
              className="nn-option"
              // The field keeps the focus, so the list stays open until the choice is made.
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => pick(member)}
            >
              <span className="nn-option-title">{member.displayName}</span>
            </li>
          ))}
        </ul>
      ) : null}
      {isLoadingMembers ? <p className="nn-muted">Loading members…</p> : null}
      <p className="nn-visually-hidden" role="status">
        {query !== null && context.members !== null && query.start !== dismissed
          ? suggestions.length === 0
            ? 'No member matches'
            : `${suggestions.length} members to choose from`
          : ''}
      </p>
      {error !== null ? (
        <p id={errorId} className="nn-composer-error" role="alert">
          {error}
        </p>
      ) : null}
      <div className="nn-composer-actions">
        {props.onCancel !== undefined ? (
          <button type="button" className="nn-button" onClick={props.onCancel}>
            {draft === undefined ? 'Cancel' : 'Discard'}
          </button>
        ) : null}
        <button type="submit" className="nn-button nn-button-primary" disabled={isSending}>
          {isSending ? 'Sending…' : props.submitLabel}
        </button>
      </div>
    </form>
  );
}
