import { useEffect, useRef, useState } from 'react';
import type { ReactElement } from 'react';
import { createHttpApiClient, formatRequestError } from '../api.js';
import type { WorkspacePageApi } from '../api.js';
import { App } from '../app.js';
import { createWebAuthClient } from '../auth-client.js';
import type { SessionProfile, SessionUser, WebAuthClient } from '../auth-client.js';
import { flushContent } from '../content-flush.js';
import { contentSaveOutbox } from '../content-save-outbox.js';
import { createShellStore } from '../shell-store.js';
import { AuthScreen } from './auth-screen.js';
import { SignInScreen } from './sign-in-screen.js';
import type { SignInScreenProps } from './sign-in-screen.js';

type SignInOptions = Pick<SignInScreenProps, 'providerName' | 'loginUrl' | 'canUseStub'>;

type GateState =
  | { readonly kind: 'loading' }
  | { readonly kind: 'error'; readonly message: string }
  | { readonly kind: 'sign-in'; readonly signIn: SignInOptions }
  | { readonly kind: 'stub' }
  | { readonly kind: 'session'; readonly user: SessionUser; readonly signIn: SignInOptions };

async function findGateState(client: WebAuthClient): Promise<GateState> {
  const { oidc, stub, providerName, loginUrl } = await client.getConfig();
  if (!oidc) return { kind: 'stub' };
  if (providerName === null || loginUrl === null) throw new Error('Invalid auth config response');
  const signIn = { providerName, loginUrl, canUseStub: stub };
  const user = await client.getSession();
  return user === null ? { kind: 'sign-in', signIn } : { kind: 'session', user, signIn };
}

const defaultAuthClient = (): WebAuthClient => createWebAuthClient({ baseUrl: '' });
const defaultApi = (subject: string): WorkspacePageApi =>
  createHttpApiClient({ baseUrl: '', subject });

interface AppSessionProps {
  readonly subject: string;
  readonly createApi: (subject: string) => WorkspacePageApi;
  /** `null` is a stub login. */
  readonly session: {
    readonly user: SessionProfile;
    readonly onSignOut: () => Promise<void>;
  } | null;
}

/** The app for one identity, with its own store. Another identity needs another `key`. */
function AppSession({ subject, createApi, session }: AppSessionProps): ReactElement {
  const [store] = useState(() =>
    createShellStore({
      subject,
      createApi,
      beforePageTrashed: flushContent,
      onPageDeleted: (target) => contentSaveOutbox.discardPage(target),
    }),
  );
  useEffect(() => {
    void store.loadWorkspaces();
  }, [store]);

  if (session === null) return <App store={store} />;

  const signOut = async (): Promise<void> => {
    // Without the cookie, the server would refuse the text that is not stored yet.
    const { selectedWorkspaceId: workspaceId, selectedId: pageId } = store.getState();
    if (workspaceId !== null && pageId !== null) {
      await flushContent([{ workspaceId, pageId, subject }]);
    }
    await session.onSignOut();
  };
  return <App store={store} sessionUser={session.user} onSignOut={signOut} showStubLogin={false} />;
}

export interface AuthGateProps {
  readonly createAuthClient?: () => WebAuthClient;
  readonly defaultStubSubject?: string;
  readonly createApi?: (subject: string) => WorkspacePageApi;
}

/** Finds out who uses the app, and shows the app or the way to sign in. */
export function AuthGate({
  createAuthClient = defaultAuthClient,
  defaultStubSubject = 'alice',
  createApi = defaultApi,
}: AuthGateProps): ReactElement {
  const [client] = useState(createAuthClient);
  const [state, setState] = useState<GateState>({ kind: 'loading' });
  const [attempt, setAttempt] = useState(0);
  const isMountedRef = useRef(false);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    let isCurrent = true;
    const finish = (next: GateState): void => {
      if (isCurrent) setState(next);
    };
    findGateState(client).then(finish, (error: unknown) =>
      finish({ kind: 'error', message: formatRequestError(error) }),
    );
    return () => {
      isCurrent = false;
    };
  }, [client, attempt]);

  switch (state.kind) {
    case 'loading':
      return (
        <AuthScreen state="loading">
          <div className="nn-auth-intro">
            <h1>NotNote</h1>
            <p role="status" className="nn-muted">
              Loading...
            </p>
          </div>
        </AuthScreen>
      );
    case 'error':
      return (
        <AuthScreen state="error">
          <h1>NotNote</h1>
          <div role="alert" data-testid="auth-error">
            {state.message}
          </div>
          <div className="nn-auth-actions">
            <button
              type="button"
              className="nn-button"
              onClick={() => {
                setState({ kind: 'loading' });
                setAttempt((count) => count + 1);
              }}
            >
              Retry
            </button>
          </div>
        </AuthScreen>
      );
    case 'sign-in':
      return <SignInScreen {...state.signIn} onUseStub={() => setState({ kind: 'stub' })} />;
    case 'stub':
      return (
        <AppSession key="stub" subject={defaultStubSubject} createApi={createApi} session={null} />
      );
    case 'session': {
      const { user, signIn } = state;
      const onSignOut = async (): Promise<void> => {
        await client.logout();
        if (isMountedRef.current) setState({ kind: 'sign-in', signIn });
      };
      return (
        <AppSession
          key={`session:${user.id}`}
          subject={user.id}
          createApi={createApi}
          session={{ user, onSignOut }}
        />
      );
    }
  }
}
