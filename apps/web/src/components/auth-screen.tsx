import type { ReactElement, ReactNode } from 'react';
import { themeCss } from '@notnote/ui';
import { SHELL_CSS } from '../shell-styles.js';
import { useDocumentTitle } from '../use-document-title.js';

export interface AuthScreenProps {
  readonly state: 'loading' | 'error' | 'sign-in';
  readonly testId?: string;
  readonly children: ReactNode;
}

/** The page while there is no shell: the name of the app, and one thing to know or do. */
export function AuthScreen({ state, testId, children }: AuthScreenProps): ReactElement {
  // After signing out, the tab must not keep the title of the page that was open.
  useDocumentTitle(null);
  return (
    <div className="nn-shell nn-auth" data-state={state} data-testid={testId}>
      <style>{themeCss() + SHELL_CSS}</style>
      <main>
        <div className="nn-auth-body">{children}</div>
      </main>
    </div>
  );
}
