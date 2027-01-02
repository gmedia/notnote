import { createElement as h } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { SignInScreen } from '../src/index.js';
import type { SignInScreenProps } from '../src/index.js';

const markup = (props: Partial<SignInScreenProps> = {}) =>
  renderToStaticMarkup(
    h(SignInScreen, {
      providerName: 'Keycloak',
      loginUrl: '/v1/auth/login',
      canUseStub: false,
      onUseStub: () => {},
      ...props,
    }),
  );

describe('SignInScreen', () => {
  it('has the heading and the link to the provider in the main landmark', () => {
    const html = markup();
    expect(html).toContain('data-testid="sign-in-screen"');
    expect(html).toMatch(/<main>.*<h1>NotNote<\/h1>.*<\/main>/s);
    expect(html).toContain('Sign-in is required');
    expect(html).toMatch(/<a [^>]*href="\/v1\/auth\/login"[^>]*>Sign in with Keycloak<\/a>/);
  });

  it('offers the stub login only when the server allows it', () => {
    expect(markup()).not.toContain('<button');
    expect(markup({ canUseStub: true })).toMatch(/<button [^>]*>Use stub login<\/button>/);
  });

  it('shows an error only when there is one', () => {
    expect(markup()).not.toContain('data-testid="sign-in-error"');
    expect(markup({ errorMessage: 'Try again' })).toContain(
      '<div role="alert" data-testid="sign-in-error">Try again</div>',
    );
  });
});
