// @vitest-environment jsdom
import { act, createElement as h } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ApiTokenClient, ApiTokenItem } from '../src/api-token-client.js';
import { ApiClientError } from '../src/api.js';
import { ApiTokensSection } from '../src/components/api-tokens-section.js';
import { SettingsDialog } from '../src/components/settings-dialog.js';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const item = (id: string, name: string, lastUsedAt: string | null = null): ApiTokenItem => ({
  id,
  name,
  prefix: `ntn_${id}`,
  createdAt: '2026-01-01T12:00:00.000Z',
  lastUsedAt,
});
const backup = item('t1', 'Backup');
const sync = item('t2', 'Sync', '2026-02-03T12:00:00.000Z');
const fresh = item('t3', 'Deploy');
const SECRET = `ntn_t3${'x'.repeat(41)}`;

const client = {
  list: vi.fn<ApiTokenClient['list']>(),
  create: vi.fn<ApiTokenClient['create']>(),
  revoke: vi.fn<ApiTokenClient['revoke']>(),
};
const createClient = vi.fn((_subject: string): ApiTokenClient => client);
const writeText = vi.fn<(text: string) => Promise<void>>();

let root: Root;
let container: HTMLDivElement;

const setClipboard = (value: unknown) =>
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value });

beforeEach(() => {
  for (const method of Object.values(client)) method.mockReset();
  createClient.mockClear();
  writeText.mockReset().mockResolvedValue(undefined);
  setClipboard({ writeText });
  client.list.mockResolvedValue([sync, backup]);
  localStorage.clear();
  sessionStorage.clear();
  container = document.body.appendChild(document.createElement('div'));
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  Reflect.deleteProperty(navigator, 'clipboard');
  vi.unstubAllGlobals();
});

const show = (subject = 'alice', isOpen = true) =>
  act(async () => root.render(h(ApiTokensSection, { subject, isOpen, createClient })));

const byTestId = (id: string) => container.querySelector<HTMLElement>(`[data-testid="${id}"]`);
const texts = (id: string) =>
  [...container.querySelectorAll(`[data-testid="${id}"]`)].map((each) => each.textContent);
const state = () => byTestId('api-tokens-status')?.dataset['state'];
const nameInput = () => {
  const input = container.querySelector<HTMLInputElement>('input[aria-label="Token name"]');
  if (input === null) throw new Error('Missing the name');
  return input;
};
const button = (name: string) =>
  [...container.querySelectorAll('button')].find(
    (each) => (each.getAttribute('aria-label') ?? each.textContent) === name,
  );
const click = (name: string) =>
  act(async () => {
    const target = button(name);
    if (target === undefined) throw new Error(`Missing button ${name}`);
    target.click();
  });
const type = (value: string) =>
  act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(
      nameInput(),
      value,
    );
    nameInput().dispatchEvent(new Event('input', { bubbles: true }));
  });
const submit = () =>
  act(async () =>
    container
      .querySelector<HTMLFormElement>('form[aria-label="Create API token"]')
      ?.requestSubmit(),
  );

async function createFresh(): Promise<void> {
  client.create.mockResolvedValue({ token: SECRET, apiToken: fresh });
  client.list.mockResolvedValue([fresh, sync, backup]);
  await type(' Deploy ');
  await submit();
}

describe('markup', () => {
  it('has a heading, a labelled form and no empty state before the list is known', () => {
    const globalFetch = vi.fn<typeof fetch>();
    vi.stubGlobal('fetch', globalFetch);
    const html = renderToStaticMarkup(h(ApiTokensSection, { subject: 'alice', isOpen: true }));
    expect(html).toMatch(
      /<section aria-labelledby="([^"]+)"[^>]*><h3 id="\1"[^>]*>API tokens<\/h3>/,
    );
    expect(html).toContain('aria-label="Create API token"');
    expect(html).toContain('aria-label="Token name"');
    expect(html).toContain('data-testid="api-tokens-status" data-state="loading"');
    expect(html).toContain('aria-label="API tokens" data-testid="api-token-list"');
    expect(html).not.toContain('api-tokens-empty');
    expect(globalFetch).not.toHaveBeenCalled();
  });

  const settings = (workspaceId: string | null) =>
    renderToStaticMarkup(
      h(SettingsDialog, {
        isOpen: true,
        workspaceId,
        subject: 'alice',
        sessionUser: { displayName: 'Ann', email: null },
        onSwitchUser: () => {},
        onImported: () => {},
        onClose: () => {},
      }),
    );

  it('comes after the account and before the members in the settings', () => {
    const html = settings('ws');
    const places = [
      '>Account</h3>',
      'aria-label="Stub login"',
      '>API tokens</h3>',
      '>Workspace members</h3>',
    ].map((part) => html.indexOf(part));
    expect(places).not.toContain(-1);
    expect(places).toEqual([...places].sort((a, b) => a - b));
  });

  it('is there without a workspace', () => {
    expect(settings(null)).toContain('>API tokens</h3>');
  });
});

describe('the list', () => {
  it('loads each time the settings open', async () => {
    await show('alice', false);
    expect(client.list).not.toHaveBeenCalled();
    await show();
    expect(createClient).toHaveBeenLastCalledWith('alice');
    await show('alice', false);
    await show();
    expect(client.list).toHaveBeenCalledTimes(2);
  });

  it('says that it is loading', async () => {
    client.list.mockReturnValue(new Promise(() => {}));
    await show();
    expect(state()).toBe('loading');
    expect(byTestId('api-tokens-status')?.textContent).toBe('Loading API tokens...');
    expect(byTestId('api-tokens-empty')).toBeNull();
  });

  it('shows the name, the prefix and both dates', async () => {
    await show();
    expect(state()).toBe('ready');
    expect(texts('api-token-name')).toEqual(['Sync', 'Backup']);
    expect(texts('api-token-prefix')).toEqual(['ntn_t2', 'ntn_t1']);
    const [used, unused] = texts('api-token-last-used');
    expect(used).toContain('Last used Feb 3, 2026');
    expect(unused).toBe('Never used');
    expect(byTestId('api-token-row')?.dataset['tokenId']).toBe('t2');
    expect(byTestId('api-token-row')?.textContent).toContain('Created Jan 1, 2026');
  });

  it('says that there are none', async () => {
    client.list.mockResolvedValue([]);
    await show();
    expect(byTestId('api-tokens-empty')?.textContent).toBe('No API tokens');
  });

  it('shows a failed load and can repeat it', async () => {
    client.list.mockRejectedValueOnce(new ApiClientError('Down', 500, null));
    await show();
    expect(state()).toBe('error');
    expect(byTestId('api-tokens-error')?.textContent).toBe('Down');
    expect(byTestId('api-tokens-error')?.getAttribute('role')).toBe('alert');
    expect(byTestId('api-tokens-empty')).toBeNull();
    await click('Retry API tokens');
    expect(byTestId('api-tokens-error')).toBeNull();
    expect(texts('api-token-name')).toEqual(['Sync', 'Backup']);
  });

  it('ignores the answer for the user before', async () => {
    let answerOld = (_tokens: readonly ApiTokenItem[]) => {};
    client.list.mockReturnValueOnce(new Promise((resolve) => (answerOld = resolve)));
    await show('alice');
    client.list.mockResolvedValue([backup]);
    await show('bob');
    expect(createClient).toHaveBeenLastCalledWith('bob');
    await act(async () => answerOld([sync]));
    expect(texts('api-token-name')).toEqual(['Backup']);
  });

  it('ignores an answer from before the settings were closed and opened again', async () => {
    let answerOld = (_tokens: readonly ApiTokenItem[]) => {};
    client.list.mockReturnValueOnce(new Promise((resolve) => (answerOld = resolve)));
    await show();
    await show('alice', false);
    client.list.mockResolvedValue([backup]);
    await show();
    await act(async () => answerOld([sync]));
    expect(texts('api-token-name')).toEqual(['Backup']);
  });
});

describe('creating a token', () => {
  it.each([
    ['', 'Enter a name for the token'],
    ['   ', 'Enter a name for the token'],
    ['x'.repeat(101), 'A token name has at most 100 characters'],
    ['a\u0007b', 'A token name cannot have control characters'],
    ['a\u0085b', 'A token name cannot have control characters'],
  ])('refuses the name %j and sends nothing', async (name, problem) => {
    await show();
    await type(name);
    await submit();
    expect(byTestId('api-token-create-error')?.textContent).toBe(problem);
    expect(byTestId('api-token-create-error')?.getAttribute('role')).toBe('alert');
    expect(client.create).not.toHaveBeenCalled();
  });

  it('accepts 100 characters around which there are spaces', async () => {
    await show();
    client.create.mockResolvedValue({ token: SECRET, apiToken: fresh });
    await type(` ${'x'.repeat(100)} `);
    await submit();
    expect(client.create).toHaveBeenCalledWith('x'.repeat(100));
  });

  it('shows the token once, beside a new row that does not have it', async () => {
    await show();
    await createFresh();
    expect(client.create.mock.calls).toEqual([['Deploy']]);
    expect(nameInput().value).toBe('');
    expect(byTestId('new-api-token')?.textContent).toContain('shown only once');
    expect(byTestId('new-api-token-value')?.textContent).toBe(SECRET);
    expect(document.activeElement?.textContent).toBe('Copy “Deploy” now');
    expect(texts('api-token-name')).toEqual(['Deploy', 'Sync', 'Backup']);
    expect(byTestId('api-token-list')?.innerHTML).not.toContain(SECRET);
  });

  it('shows the new row even if the list cannot be loaded again', async () => {
    await show();
    client.create.mockResolvedValue({ token: SECRET, apiToken: fresh });
    client.list.mockRejectedValue(new ApiClientError('Down', 500, null));
    await type('Deploy');
    await submit();
    expect(texts('api-token-name')).toEqual(['Deploy', 'Sync', 'Backup']);
    expect(byTestId('new-api-token-value')?.textContent).toBe(SECRET);
    expect(byTestId('api-tokens-error')?.textContent).toBe('Down');
    expect(byTestId('api-token-create-error')).toBeNull();
  });

  it('forgets the token after Done, also when the settings open again', async () => {
    await show();
    await createFresh();
    await click('Done');
    expect(byTestId('new-api-token')).toBeNull();
    expect(container.innerHTML).not.toContain(SECRET);
    await show('alice', false);
    await show();
    expect(container.innerHTML).not.toContain(SECRET);
    expect(texts('api-token-name')).toContain('Deploy');
  });

  it('never shows the token to another user', async () => {
    await show();
    await createFresh();
    await show('bob');
    await show('alice');
    expect(container.innerHTML).not.toContain(SECRET);
  });

  it('drops a token that arrives after the user changed', async () => {
    await show();
    let answer = (_created: { token: string; apiToken: ApiTokenItem }) => {};
    client.create.mockReturnValue(new Promise((resolve) => (answer = resolve)));
    await type('Deploy');
    await submit();
    await show('bob');
    await act(async () => answer({ token: SECRET, apiToken: fresh }));
    expect(container.innerHTML).not.toContain(SECRET);
    expect(texts('api-token-name')).toEqual(['Sync', 'Backup']);
  });

  it('stores the token nowhere', async () => {
    const setItem = vi.spyOn(Storage.prototype, 'setItem');
    await show();
    await createFresh();
    await click('Copy token');
    await click('Done');
    expect(setItem).not.toHaveBeenCalled();
    expect(JSON.stringify([{ ...localStorage }, { ...sessionStorage }])).not.toContain(SECRET);
    setItem.mockRestore();
  });

  it('keeps the name when the API refuses it', async () => {
    await show();
    client.create.mockRejectedValue(new ApiClientError('Not valid', 400, 'invalid_body'));
    await type(' Deploy ');
    await submit();
    expect(byTestId('api-token-create-error')?.textContent).toBe('Not valid');
    expect(nameInput().value).toBe(' Deploy ');
    expect(byTestId('new-api-token')).toBeNull();
    expect(button('Create token')?.disabled).toBe(false);
  });

  it('sends one request for a double submit', async () => {
    await show();
    client.create.mockReturnValue(new Promise(() => {}));
    await type('Deploy');
    await submit();
    expect(button('Create token')?.disabled).toBe(true);
    await submit();
    expect(client.create).toHaveBeenCalledTimes(1);
  });
});

describe('copying the token', () => {
  it('says that it is copied', async () => {
    await show();
    await createFresh();
    expect(byTestId('copy-token-status')?.textContent).toBe('');
    await click('Copy token');
    expect(writeText.mock.calls).toEqual([[SECRET]]);
    expect(byTestId('copy-token-status')?.textContent).toBe('Copied');
  });

  it.each([
    ['there is no clipboard', () => setClipboard(undefined)],
    ['the browser refuses', () => writeText.mockRejectedValue(new Error('Denied'))],
  ])('keeps the token on screen when %s', async (_name, prepare) => {
    prepare();
    await show();
    await createFresh();
    await click('Copy token');
    expect(byTestId('copy-token-status')?.textContent).toContain('Could not copy');
    expect(byTestId('new-api-token-value')?.textContent).toBe(SECRET);
  });
});

describe('revoking a token', () => {
  it('asks first, and the row stays gone afterwards', async () => {
    await show();
    await click('Revoke token Backup');
    expect(client.revoke).not.toHaveBeenCalled();
    expect(button('Confirm revoke token Backup')?.textContent).toBe('Confirm revoke');
    client.revoke.mockResolvedValue(undefined);
    client.list.mockRejectedValue(new ApiClientError('Down', 500, null));
    await click('Confirm revoke token Backup');
    expect(client.revoke.mock.calls).toEqual([['t1']]);
    expect(texts('api-token-name')).toEqual(['Sync']);
  });

  it('takes the question back', async () => {
    await show();
    await click('Revoke token Backup');
    await click('Cancel');
    expect(button('Confirm revoke token Backup')).toBeUndefined();
    expect(document.activeElement).toBe(button('Revoke token Backup'));

    await click('Revoke token Backup');
    await show('alice', false);
    await show();
    expect(button('Confirm revoke token Backup')).toBeUndefined();
    expect(client.revoke).not.toHaveBeenCalled();
  });

  it('shows why it failed in the row', async () => {
    await show();
    client.revoke.mockRejectedValue(new ApiClientError('Token not found', 404, 'token_not_found'));
    await click('Revoke token Backup');
    await click('Confirm revoke token Backup');
    const error = byTestId('api-token-row-error');
    expect(error?.textContent).toBe('Token not found');
    expect(error?.getAttribute('role')).toBe('alert');
    expect(error?.closest('li')?.dataset['tokenId']).toBe('t1');
    expect(texts('api-token-name')).toEqual(['Sync', 'Backup']);
  });

  it('sends one request for two clicks', async () => {
    await show();
    client.revoke.mockReturnValue(new Promise(() => {}));
    await click('Revoke token Backup');
    await click('Confirm revoke token Backup');
    expect(button('Confirm revoke token Backup')?.disabled).toBe(true);
    await click('Confirm revoke token Backup');
    expect(client.revoke).toHaveBeenCalledTimes(1);
  });

  it('hides a new token that was revoked at once', async () => {
    await show();
    await createFresh();
    client.revoke.mockResolvedValue(undefined);
    client.list.mockResolvedValue([sync, backup]);
    await click('Revoke token Deploy');
    await click('Confirm revoke token Deploy');
    expect(byTestId('new-api-token')).toBeNull();
    expect(container.innerHTML).not.toContain(SECRET);
  });
});
