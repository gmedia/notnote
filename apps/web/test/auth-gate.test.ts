// @vitest-environment jsdom
import { act, createElement as h } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiClientError } from '../src/api.js';
import type { WorkspacePageApi } from '../src/api.js';
import type { AuthConfig, SessionUser, WebAuthClient } from '../src/auth-client.js';
import { AuthGate } from '../src/components/auth-gate.js';
import { registerContentFlush } from '../src/content-flush.js';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const stubOnly: AuthConfig = { oidc: false, stub: true, providerName: null, loginUrl: null };
const oidc: AuthConfig = {
  oidc: true,
  stub: false,
  providerName: 'Keycloak',
  loginUrl: '/v1/auth/login',
};
const ann: SessionUser = { id: 'user-ann', displayName: 'Ann Lee', email: 'ann@example.test' };

const client = {
  getConfig: vi.fn<WebAuthClient['getConfig']>(),
  getSession: vi.fn<WebAuthClient['getSession']>(),
  logout: vi.fn<WebAuthClient['logout']>(),
};
const listWorkspaces = vi.fn<WorkspacePageApi['listWorkspaces']>();
const unused = () => Promise.reject(new Error('Not used'));
const api: WorkspacePageApi = {
  listWorkspaces,
  createWorkspace: unused,
  listPages: () => Promise.resolve([{ id: 'p-1', title: 'Plan', parentId: null, kind: 'page' }]),
  createPage: unused,
  renamePage: unused,
  movePage: unused,
};
const createApi = vi.fn((_subject: string) => api);

let root: Root;
let container: HTMLDivElement;
const originalMatchMedia = window.matchMedia;

beforeEach(() => {
  for (const method of [...Object.values(client), listWorkspaces]) method.mockReset();
  createApi.mockClear();
  client.getConfig.mockResolvedValue(oidc);
  client.getSession.mockResolvedValue(null);
  client.logout.mockResolvedValue(undefined);
  listWorkspaces.mockResolvedValue([]);
  vi.stubGlobal(
    'fetch',
    vi.fn<typeof fetch>(() => Promise.resolve(new Response('{}', { status: 500 }))),
  );
  window.matchMedia = (media) =>
    Object.assign(new EventTarget(), {
      matches: false,
      media,
      onchange: null,
      addListener: () => {},
      removeListener: () => {},
    });
  HTMLDialogElement.prototype.showModal = function showModal(this: HTMLDialogElement): void {
    this.setAttribute('open', '');
  };
  HTMLDialogElement.prototype.close = function close(this: HTMLDialogElement): void {
    this.removeAttribute('open');
  };
  container = document.body.appendChild(document.createElement('div'));
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  window.matchMedia = originalMatchMedia;
  vi.unstubAllGlobals();
});

const show = () =>
  act(async () => root.render(h(AuthGate, { createAuthClient: () => client, createApi })));
const byTestId = (id: string) => container.querySelector<HTMLElement>(`[data-testid="${id}"]`);
const heading = () => container.querySelector('h1')?.textContent;
const hasShell = () => container.querySelector('.nn-sidebar') !== null;
const button = (name: string) =>
  [...container.querySelectorAll('button')].find(
    (each) => (each.getAttribute('aria-label') ?? each.textContent?.trim()) === name,
  );
const click = (name: string) =>
  act(async () => {
    const target = button(name);
    if (target === undefined) throw new Error(`Missing button ${name}`);
    target.click();
  });

describe('while the gate does not know the user', () => {
  it('renders on a server without a request', () => {
    const html = renderToStaticMarkup(h(AuthGate, { createAuthClient: () => client, createApi }));
    expect(html).toContain('<h1>NotNote</h1>');
    expect(client.getConfig).not.toHaveBeenCalled();
  });

  it('says that it is loading', async () => {
    client.getConfig.mockReturnValue(new Promise(() => {}));
    await show();
    expect(container.querySelector('main h1')?.textContent).toBe('NotNote');
    expect(container.querySelector('main [role="status"]')?.textContent).toBe('Loading...');
    expect(hasShell()).toBe(false);
  });

  it('ignores answers after it is gone', async () => {
    let answer = (_config: AuthConfig) => {};
    client.getConfig.mockReturnValue(new Promise((resolve) => (answer = resolve)));
    await show();
    await act(async () => root.render(null));
    await act(async () => answer(stubOnly));
    expect(container.childElementCount).toBe(0);
    expect(createApi).not.toHaveBeenCalled();
  });

  it('shows a failed config and can repeat it', async () => {
    client.getConfig.mockRejectedValueOnce(new ApiClientError('Down', 503, null));
    await show();
    expect(heading()).toBe('NotNote');
    expect(byTestId('auth-error')?.textContent).toBe('Down');
    expect(byTestId('auth-error')?.getAttribute('role')).toBe('alert');
    expect(client.getSession).not.toHaveBeenCalled();
    await click('Retry');
    expect(byTestId('auth-error')).toBeNull();
    expect(byTestId('sign-in-screen')).not.toBeNull();
  });

  it('shows a failed session check instead of asking to sign in', async () => {
    client.getSession.mockRejectedValueOnce(new ApiClientError('Broken', 500, null));
    await show();
    expect(byTestId('auth-error')?.textContent).toBe('Broken');
    expect(byTestId('sign-in-screen')).toBeNull();
  });

  it('refuses OIDC without a login URL', async () => {
    client.getConfig.mockResolvedValue({ ...oidc, loginUrl: null });
    await show();
    expect(byTestId('auth-error')?.textContent).toBe('Request failed');
  });
});

describe('without OIDC', () => {
  it('opens the app for the default stub user', async () => {
    client.getConfig.mockResolvedValue(stubOnly);
    await show();
    expect(hasShell()).toBe(true);
    expect(heading()).toBe('NotNote');
    expect(createApi.mock.calls).toEqual([['alice']]);
    expect(listWorkspaces).toHaveBeenCalledTimes(1);
    expect(client.getSession).not.toHaveBeenCalled();
    await click('Settings & import');
    expect(container.querySelector('form[aria-label="Stub login"]')).not.toBeNull();
    expect(byTestId('sign-out')).toBeNull();
  });
});

describe('with OIDC and nobody signed in', () => {
  it('links to the provider', async () => {
    await show();
    expect(heading()).toBe('NotNote');
    const link = container.querySelector('a');
    expect(link?.getAttribute('href')).toBe('/v1/auth/login');
    expect(link?.textContent).toBe('Sign in with Keycloak');
    expect(button('Use stub login')).toBeUndefined();
    expect(hasShell()).toBe(false);
    expect(createApi).not.toHaveBeenCalled();
  });

  it('can continue with the stub login when the server allows both', async () => {
    client.getConfig.mockResolvedValue({ ...oidc, stub: true });
    await show();
    await click('Use stub login');
    expect(hasShell()).toBe(true);
    expect(createApi.mock.calls).toEqual([['alice']]);
    expect(container.querySelector('form[aria-label="Stub login"]')).not.toBeNull();
  });
});

describe('with OIDC and a session', () => {
  beforeEach(() => client.getSession.mockResolvedValue(ann));

  it('opens the app as that user and names them in the settings', async () => {
    await show();
    expect(hasShell()).toBe(true);
    expect(createApi.mock.calls).toEqual([['user-ann']]);
    expect(listWorkspaces).toHaveBeenCalledTimes(1);
    await click('Settings & import');
    const account = container.querySelector('section[aria-labelledby="nn-account-title"]');
    expect(account?.querySelector('h3')?.textContent).toBe('Account');
    expect(account?.textContent).toContain('Ann Lee');
    expect(account?.textContent).toContain('ann@example.test');
    expect(container.querySelector('form[aria-label="Stub login"]')).toBeNull();
  });

  it('leaves out an email that is not known', async () => {
    client.getSession.mockResolvedValue({ ...ann, email: null });
    await show();
    expect(container.querySelector('.nn-account .nn-member-label')?.textContent).toBe('Ann Lee');
  });

  it('returns to the sign-in screen after signing out', async () => {
    await show();
    document.title = 'Secret plan · NotNote';
    await click('Settings & import');
    await click('Sign out');
    expect(client.logout).toHaveBeenCalledTimes(1);
    expect(byTestId('sign-in-screen')).not.toBeNull();
    expect(hasShell()).toBe(false);
    expect(document.title).toBe('NotNote');
  });

  it('sends one request while signing out', async () => {
    client.logout.mockReturnValue(new Promise(() => {}));
    await show();
    await click('Sign out');
    expect(button('Sign out')?.disabled).toBe(true);
    await click('Sign out');
    expect(client.logout).toHaveBeenCalledTimes(1);
  });

  it('keeps the app open and says why when signing out fails', async () => {
    client.logout.mockRejectedValueOnce(new ApiClientError('Try later', 500, null));
    await show();
    await click('Settings & import');
    await click('Sign out');
    expect(byTestId('sign-out-error')?.textContent).toBe('Try later');
    expect(byTestId('sign-out-error')?.getAttribute('role')).toBe('alert');
    expect(hasShell()).toBe(true);
    expect(button('Sign out')?.disabled).toBe(false);
    await click('Sign out');
    expect(byTestId('sign-in-screen')).not.toBeNull();
  });

  it('stores the text of the open page while the session still exists', async () => {
    listWorkspaces.mockResolvedValue([
      { id: 'ws-1', name: 'One', slug: 'one', createdAt: '2026-01-01' },
    ]);
    await show();
    await act(async () =>
      container.querySelector<HTMLElement>('[role="treeitem"][data-page-id="p-1"]')?.click(),
    );
    const steps: string[] = [];
    const target = { workspaceId: 'ws-1', pageId: 'p-1', subject: 'user-ann' };
    const withdraw = registerContentFlush(target, async () => void steps.push('flush'));
    client.logout.mockImplementation(async () => void steps.push('logout'));
    await click('Sign out');
    withdraw();
    expect(steps).toEqual(['flush', 'logout']);
  });
});
