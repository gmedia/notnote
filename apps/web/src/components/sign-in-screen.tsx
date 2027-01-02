import type { ReactElement } from 'react';
import { AuthScreen } from './auth-screen.js';

export interface SignInScreenProps {
  readonly providerName: string;
  /** The API redirects from here to the provider, so this is a link and not a request. */
  readonly loginUrl: string;
  readonly canUseStub: boolean;
  readonly onUseStub: () => void;
  readonly errorMessage?: string | null;
}

export function SignInScreen(props: SignInScreenProps): ReactElement {
  const errorMessage = props.errorMessage ?? null;
  return (
    <AuthScreen state="sign-in" testId="sign-in-screen">
      <div className="nn-auth-intro">
        <h1>NotNote</h1>
        <p className="nn-muted">Sign-in is required to open your workspaces.</p>
      </div>
      {errorMessage !== null ? (
        <div role="alert" data-testid="sign-in-error">
          {errorMessage}
        </div>
      ) : null}
      <div className="nn-auth-actions">
        <a className="nn-button nn-button-primary" href={props.loginUrl}>
          {`Sign in with ${props.providerName}`}
        </a>
        {props.canUseStub ? (
          <button type="button" className="nn-button" onClick={props.onUseStub}>
            Use stub login
          </button>
        ) : null}
      </div>
    </AuthScreen>
  );
}
