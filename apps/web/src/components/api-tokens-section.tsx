import { useEffect, useRef, useState } from 'react';
import type { FormEvent, ReactElement } from 'react';
import { formatRequestError } from '../api.js';
import { createApiTokenClient } from '../api-token-client.js';
import type { ApiTokenClient, ApiTokenItem, CreatedApiToken } from '../api-token-client.js';
import { restoreLostFocus } from '../restore-focus.js';
import { useAction } from '../use-action.js';
import { useLoadedList } from '../use-loaded-list.js';
import { ConfirmButton } from './confirm-button.js';

const TITLE_ID = 'nn-api-tokens-title';
const NAME_INPUT_ID = 'nn-new-token-name';
const NEW_TOKEN_TITLE_ID = 'nn-new-token-title';

const MAX_NAME_LENGTH = 100;
/** The same characters that the API refuses. */
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f-\u009f]/;

export interface ApiTokensSectionProps {
  /** Another user starts over: nothing of the one before stays on screen. */
  readonly subject: string;
  /** The list loads each time this becomes `true`. */
  readonly isOpen: boolean;
  readonly createClient?: (subject: string) => ApiTokenClient;
}

const createDefaultClient = (subject: string): ApiTokenClient =>
  createApiTokenClient({ subject, baseUrl: '' });

function tokenNameProblem(name: string): string | null {
  if (name === '') return 'Enter a name for the token';
  if (name.length > MAX_NAME_LENGTH) {
    return `A token name has at most ${MAX_NAME_LENGTH} characters`;
  }
  return CONTROL_CHARACTERS.test(name) ? 'A token name cannot have control characters' : null;
}

function Moment(props: { readonly iso: string }): ReactElement {
  return (
    <time dateTime={props.iso}>
      {new Intl.DateTimeFormat('en', { dateStyle: 'medium', timeStyle: 'short' }).format(
        new Date(props.iso),
      )}
    </time>
  );
}

/** The only place that ever shows the token itself. */
function NewTokenPanel(props: {
  readonly created: CreatedApiToken;
  readonly onDismiss: () => void;
}): ReactElement {
  const { token, apiToken } = props.created;
  const [copyStatus, setCopyStatus] = useState('');
  const titleRef = useRef<HTMLHeadingElement>(null);

  // Nobody should miss the one chance to read it.
  useEffect(() => titleRef.current?.focus(), []);

  const copy = async (): Promise<void> => {
    try {
      // Missing on a page that is served over plain HTTP.
      await navigator.clipboard.writeText(token);
      setCopyStatus('Copied');
    } catch {
      setCopyStatus('Could not copy. Select the token and copy it yourself.');
    }
  };

  return (
    <div
      role="group"
      aria-labelledby={NEW_TOKEN_TITLE_ID}
      data-testid="new-api-token"
      className="nn-new-token"
    >
      <h4 id={NEW_TOKEN_TITLE_ID} ref={titleRef} tabIndex={-1}>
        {`Copy “${apiToken.name}” now`}
      </h4>
      <p className="nn-admin-hint">
        This token is shown only once. Keep it somewhere safe: anyone who has it can act as you.
      </p>
      <code data-testid="new-api-token-value" className="nn-token-code nn-new-token-value">
        {token}
      </code>
      <div className="nn-new-token-actions">
        <button type="button" className="nn-button-primary" onClick={() => void copy()}>
          Copy token
        </button>
        <button type="button" data-testid="dismiss-new-token" onClick={props.onDismiss}>
          Done
        </button>
        <span role="status" data-testid="copy-token-status" className="nn-muted nn-admin-notice">
          {copyStatus}
        </span>
      </div>
    </div>
  );
}

function ApiTokenRow(props: {
  readonly isOpen: boolean;
  readonly token: ApiTokenItem;
  readonly revoke: () => Promise<void>;
}): ReactElement {
  const { isOpen, token } = props;
  const hintId = `nn-token-revoke-hint-${token.id}`;
  const [isConfirming, setIsConfirming] = useState(false);
  const revoking = useAction(formatRequestError, `#${TITLE_ID}`);
  const wasConfirmingRef = useRef(false);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const revokeRef = useRef<HTMLButtonElement>(null);

  // The focus follows the controls that take each other's place.
  useEffect(() => {
    if (wasConfirmingRef.current === isConfirming) return;
    wasConfirmingRef.current = isConfirming;
    (isConfirming ? cancelRef : revokeRef).current?.focus();
  }, [isConfirming]);

  // An old question must not wait for a click when the settings open again.
  useEffect(() => {
    if (!isOpen) setIsConfirming(false);
  }, [isOpen]);

  const ask = (next: boolean): void => {
    revoking.setError(null);
    setIsConfirming(next);
  };

  return (
    <li data-testid="api-token-row" data-token-id={token.id} className="nn-group">
      <div className="nn-group-head">
        <div className="nn-member-label nn-token-label">
          <span data-testid="api-token-name" className="nn-member-name">
            {token.name}
          </span>
          <span className="nn-member-id">
            <code data-testid="api-token-prefix" className="nn-token-code">
              {token.prefix}
            </code>
            …
          </span>
          <span className="nn-member-id">
            Created <Moment iso={token.createdAt} />
          </span>
          <span data-testid="api-token-last-used" className="nn-member-id">
            {token.lastUsedAt === null ? (
              'Never used'
            ) : (
              <>
                Last used <Moment iso={token.lastUsedAt} />
              </>
            )}
          </span>
        </div>
        <div className="nn-group-actions">
          {isConfirming ? (
            <>
              <button
                ref={cancelRef}
                type="button"
                aria-describedby={hintId}
                disabled={revoking.isPending}
                onClick={() => ask(false)}
              >
                Cancel
              </button>
              <ConfirmButton
                className="nn-button-destructive"
                label={`Confirm revoke token ${token.name}`}
                isDisabled={revoking.isPending}
                onConfirm={() => void revoking.run(props.revoke)}
              >
                Confirm revoke
              </ConfirmButton>
            </>
          ) : (
            <button
              ref={revokeRef}
              type="button"
              className="nn-quiet-button nn-button-quiet-danger"
              aria-label={`Revoke token ${token.name}`}
              onClick={() => ask(true)}
            >
              Revoke
            </button>
          )}
        </div>
      </div>
      {isConfirming ? (
        <p id={hintId} className="nn-muted nn-admin-hint">
          Everything that uses this token loses access at once. This cannot be undone.
        </p>
      ) : null}
      {revoking.error !== null ? (
        <div role="alert" data-testid="api-token-row-error">
          {revoking.error}
        </div>
      ) : null}
    </li>
  );
}

function UserApiTokens({
  subject,
  isOpen,
  createClient = createDefaultClient,
}: ApiTokensSectionProps): ReactElement {
  const [name, setName] = useState('');
  /** Only ever in this state, so that leaving the page or the user forgets the token. */
  const [created, setCreated] = useState<CreatedApiToken | null>(null);
  const list = useLoadedList(isOpen, async () => createClient(subject).list());
  const creating = useAction(formatRequestError, `#${NAME_INPUT_ID}`);

  const handleCreate = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault();
    if (creating.isPending) return;
    const trimmed = name.trim();
    const problem = tokenNameProblem(trimmed);
    if (problem !== null) {
      creating.setError(problem);
      return;
    }
    void creating.run(async () => {
      const answer = await createClient(subject).create(trimmed);
      setCreated(answer);
      setName((current) => (current === name ? '' : current));
      list.patch((tokens) => [
        answer.apiToken,
        ...tokens.filter(({ id }) => id !== answer.apiToken.id),
      ]);
      await list.reload();
    });
  };

  const dismiss = (): void => {
    setCreated(null);
    restoreLostFocus(`#${NAME_INPUT_ID}`);
  };

  const revoke = async (tokenId: string): Promise<void> => {
    await createClient(subject).revoke(tokenId);
    // A token that works no longer is not worth copying.
    setCreated((current) => (current?.apiToken.id === tokenId ? null : current));
    list.patch((tokens) => tokens.filter(({ id }) => id !== tokenId));
    await list.reload();
    restoreLostFocus(`#${TITLE_ID}`);
  };

  return (
    <section aria-labelledby={TITLE_ID} className="nn-admin">
      <h3 id={TITLE_ID} tabIndex={-1}>
        API tokens
      </h3>
      <p className="nn-muted nn-admin-hint">
        Scripts and other apps can use a token to work with NotNote as you.
      </p>
      <form aria-label="Create API token" className="nn-admin-form" onSubmit={handleCreate}>
        <input
          id={NAME_INPUT_ID}
          className="nn-input"
          aria-label="Token name"
          aria-invalid={creating.error !== null}
          placeholder="Token name"
          type="text"
          autoComplete="off"
          value={name}
          onChange={(event) => setName(event.currentTarget.value)}
        />
        <button type="submit" disabled={creating.isPending}>
          Create token
        </button>
      </form>
      {creating.error !== null ? (
        <div role="alert" data-testid="api-token-create-error">
          {creating.error}
        </div>
      ) : null}
      {created !== null ? (
        <NewTokenPanel key={created.apiToken.id} created={created} onDismiss={dismiss} />
      ) : null}
      <div
        role="status"
        data-testid="api-tokens-status"
        data-state={list.status}
        className={list.items === null ? 'nn-muted nn-admin-notice' : 'nn-visually-hidden'}
      >
        {list.status === 'loading' ? 'Loading API tokens...' : ''}
      </div>
      {list.error !== null ? (
        <div className="nn-admin-failure">
          <div role="alert" data-testid="api-tokens-error">
            {list.error}
          </div>
          <button type="button" onClick={() => void list.reload()}>
            Retry API tokens
          </button>
        </div>
      ) : null}
      <ul aria-label="API tokens" data-testid="api-token-list" className="nn-group-list">
        {(list.items ?? []).map((token) => (
          <ApiTokenRow
            key={token.id}
            isOpen={isOpen}
            token={token}
            revoke={() => revoke(token.id)}
          />
        ))}
      </ul>
      {list.status === 'ready' && list.items?.length === 0 ? (
        <p data-testid="api-tokens-empty" className="nn-muted nn-admin-hint">
          No API tokens
        </p>
      ) : null}
    </section>
  );
}

/** The personal tokens of one user. They belong to the user, not to a workspace. */
export function ApiTokensSection(props: ApiTokensSectionProps): ReactElement {
  return <UserApiTokens key={props.subject} {...props} />;
}
