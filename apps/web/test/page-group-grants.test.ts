// @vitest-environment jsdom
import { act, createElement as h } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiClientError } from '../src/api.js';
import { PageSharingPanel } from '../src/components/page-sharing-panel.js';
import { createGrantClient, parsePageGrantList } from '../src/grant-client.js';
import type { PageGroupGrantItem } from '../src/grant-client.js';
import { createWorkspaceAdminClient } from '../src/workspace-admin-client.js';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const userGrant = { pageId: 'p', userId: 'u1', level: 'edit' } as const;
const groupGrant = { pageId: 'p', groupId: 'g1', level: 'read' } as const;

function makeClient(...answers: readonly Response[]) {
  const queue = [...answers];
  const requests: Array<{ url: string; method: string | undefined; body: unknown }> = [];
  const client = createGrantClient({
    workspaceId: 'ws/1',
    subject: 'alice',
    baseUrl: 'http://api.test/',
    fetchImpl: async (input, init) => {
      requests.push({ url: String(input), method: init?.method, body: init?.body });
      const next = queue.shift();
      if (next === undefined) throw new Error('Unexpected extra request');
      return next;
    },
  });
  return { client, requests };
}

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });

describe('parsePageGrantList', () => {
  it('reads both lists and only the known fields', () => {
    expect(
      parsePageGrantList({ grants: [userGrant], groupGrants: [{ ...groupGrant, extra: 1 }] }),
    ).toEqual({ grants: [userGrant], groupGrants: [groupGrant] });
  });

  it('takes an answer without group grants as one with none', () => {
    expect(parsePageGrantList({ grants: [userGrant] })).toEqual({
      grants: [userGrant],
      groupGrants: [],
    });
  });

  it.each([
    null,
    {},
    { grants: 'x', groupGrants: [] },
    { grants: [], groupGrants: {} },
    { grants: [], groupGrants: [null] },
    { grants: [], groupGrants: [{ pageId: 'p', groupId: 1, level: 'read' }] },
    { grants: [], groupGrants: [{ pageId: 'p', groupId: 'g1', level: 'admin' }] },
    { grants: [], groupGrants: [userGrant] },
  ])('refuses %j', (value) => {
    expect(() => parsePageGrantList(value)).toThrow('Invalid page grants response');
  });
});

describe('group grants of the grant client', () => {
  const url = 'http://api.test/v1/workspaces/ws%2F1/pages/p%3F/grants';

  it('loads both lists with one request', async () => {
    const { client, requests } = makeClient(
      json(200, { grants: [userGrant], groupGrants: [groupGrant] }),
    );
    expect(await client.listPageGrantData('p?')).toEqual({
      grants: [userGrant],
      groupGrants: [groupGrant],
    });
    expect(requests).toEqual([{ url, method: 'GET', body: undefined }]);
  });

  it('sets and deletes a grant', async () => {
    const { client, requests } = makeClient(
      json(200, groupGrant),
      new Response(null, { status: 204 }),
    );
    expect(await client.setPageGroupGrant('p?', 'g/1', 'read')).toEqual(groupGrant);
    expect(await client.deletePageGroupGrant('p?', 'g/1')).toBeUndefined();
    expect(requests).toEqual([
      { url: `${url}/group/g%2F1`, method: 'PUT', body: '{"level":"read"}' },
      { url: `${url}/group/g%2F1`, method: 'DELETE', body: undefined },
    ]);
  });

  it('refuses an unknown level without a request, and a malformed answer', async () => {
    const { client, requests } = makeClient(json(200, { pageId: 'p' }));
    await expect(client.setPageGroupGrant('p', 'g1', 'admin')).rejects.toThrow(
      'Invalid grant level',
    );
    expect(requests).toHaveLength(0);
    await expect(client.setPageGroupGrant('p', 'g1', 'read')).rejects.toThrow(
      'Invalid group grant response',
    );
  });

  it('maps errors of the API', async () => {
    const error = { code: 'manager_required', message: 'You cannot give up your own access' };
    const { client } = makeClient(json(409, { error }), json(403, { error: 'forbidden' }));
    await expect(client.setPageGroupGrant('p', 'g1', 'read')).rejects.toMatchObject({
      status: 409,
      ...error,
    });
    await expect(client.deletePageGroupGrant('p', 'g1')).rejects.toMatchObject({
      status: 403,
      code: 'forbidden',
    });
  });
});

describe('group grants in the sharing panel', () => {
  let root: Root | undefined;

  afterEach(async () => {
    await act(async () => root?.unmount());
    root = undefined;
    document.body.replaceChildren();
  });

  async function open(stored: readonly PageGroupGrantItem[]) {
    const listGroups = vi.fn(async () => [{ id: 'g1', name: 'Design', members: [] }]);
    const listPageGrantData = vi.fn(async () => ({ grants: [], groupGrants: [...stored] }));
    const setPageGroupGrant = vi.fn(async () => groupGrant as PageGroupGrantItem);
    const deletePageGroupGrant = vi.fn(async () => {});
    const unused = async () => {
      throw new Error('Not used');
    };
    const grantClient = {
      listPageGrants: async () => [userGrant],
      setPageGrant: unused,
      deletePageGrant: unused,
      listPageGrantData,
      setPageGroupGrant,
      deletePageGroupGrant,
    };
    const adminClient = {
      ...createWorkspaceAdminClient({ workspaceId: 'w', subject: 'alice', fetchImpl: unused }),
      listGroups,
    };
    const container = document.body.appendChild(document.createElement('div'));
    const mounted = createRoot(container);
    root = mounted;
    const show = (isOpen: boolean) =>
      act(async () =>
        mounted.render(
          h(PageSharingPanel, {
            workspaceId: 'w',
            pageId: 'p',
            subject: 'alice',
            isOpen,
            createClient: () => grantClient,
            createAdminClient: () => adminClient,
          }),
        ),
      );
    const find = <T extends Element>(selector: string): T => {
      const found = container.querySelector<T>(selector);
      if (found === null) throw new Error(`Missing ${selector}`);
      return found;
    };
    const choose = (label: string, value: string) =>
      act(async () => {
        const select = find<HTMLSelectElement>(`select[aria-label="${label}"]`);
        select.value = value;
        select.dispatchEvent(new Event('change', { bubbles: true }));
      });
    const submit = () =>
      act(async () => find<HTMLFormElement>('form[aria-label="Set group grant"]').requestSubmit());
    const groupRows = () =>
      [...container.querySelectorAll('[data-testid="page-group-grant-row"]')].map((row) => [
        row.querySelector('span')?.textContent,
        row.querySelector('[data-testid="page-group-grant-level"]')?.textContent,
      ]);
    const userRows = () => container.querySelectorAll('[data-testid="page-grant-row"]').length;
    return {
      show,
      find,
      choose,
      submit,
      groupRows,
      userRows,
      listGroups,
      listPageGrantData,
      setPageGroupGrant,
      deletePageGroupGrant,
    };
  }

  it('renders the form on the server without a request', () => {
    const createClient = vi.fn(() => {
      throw new Error('No client during render');
    });
    const html = renderToStaticMarkup(
      h(PageSharingPanel, {
        workspaceId: 'w',
        pageId: 'p',
        subject: 'alice',
        createClient,
        createAdminClient: createClient,
      }),
    );
    expect(createClient).not.toHaveBeenCalled();
    expect(html).toContain('aria-label="Set group grant"');
    expect(html).toContain('aria-label="Group"');
    expect(html).toContain('aria-label="Group grant level"');
    expect(html).toContain('Save group grant');
    expect(html).toContain('data-testid="group-grant-status" data-state="idle"');
  });

  it('loads when the panel opens, and again when it opens again', async () => {
    const view = await open([]);
    await view.show(false);
    expect(view.listGroups).not.toHaveBeenCalled();
    await view.show(true);
    expect(view.find('[data-testid="page-group-grants-empty"]').textContent).toBe(
      'No group grants',
    );
    view.listGroups.mockResolvedValue([{ id: 'g2', name: 'Sales', members: [] }]);
    await view.show(false);
    await view.show(true);
    expect(view.find('select[aria-label="Group"]').textContent).toContain('Sales');
  });

  it('sends one request for a double submit and shows the stored grant', async () => {
    const view = await open([]);
    await view.show(true);
    await view.choose('Group', 'g1');
    let finish = () => {};
    view.setPageGroupGrant.mockReturnValueOnce(
      new Promise((resolve) => (finish = () => resolve(groupGrant))),
    );
    await view.submit();
    const button = view.find<HTMLButtonElement>('form[aria-label="Set group grant"] button');
    expect(button.disabled).toBe(true);
    await view.submit();
    expect(view.setPageGroupGrant).toHaveBeenCalledTimes(1);
    expect(view.setPageGroupGrant).toHaveBeenCalledWith('p', 'g1', 'read');
    view.listPageGrantData.mockResolvedValue({ grants: [], groupGrants: [groupGrant] });
    await act(async () => finish());
    expect(view.groupRows()).toEqual([['Design', 'read']]);
    expect(view.find('[data-testid="group-grant-status"]').textContent).toBe('Saved');
  });

  it('keeps the choice and the rows when a save is a conflict', async () => {
    const view = await open([groupGrant]);
    await view.show(true);
    await view.choose('Group', 'g1');
    await view.choose('Group grant level', 'none');
    view.setPageGroupGrant.mockRejectedValue(
      new ApiClientError('You cannot give up your own manage access', 409, 'manager_required'),
    );
    await view.submit();
    const status = view.find<HTMLElement>('[data-testid="group-grant-status"]');
    expect(status.dataset['state']).toBe('error');
    expect(status.textContent).toBe('You cannot give up your own manage access');
    expect(view.find<HTMLSelectElement>('select[aria-label="Group"]').value).toBe('g1');
    expect(view.groupRows()).toEqual([['Design', 'read']]);
  });

  it('shows the ID of a group that is not in the list', async () => {
    const view = await open([{ ...groupGrant, groupId: 'gone' }]);
    await view.show(true);
    expect(view.groupRows()).toEqual([['gone', 'read']]);
    expect(view.find('[aria-label="Revoke group grant for gone"]').textContent).toBe('Revoke');
  });

  it('removes a revoked grant even if loading the list again fails', async () => {
    const view = await open([groupGrant]);
    await view.show(true);
    view.listPageGrantData.mockRejectedValue(new ApiClientError('Down', 500, null));
    await act(async () =>
      view.find<HTMLButtonElement>('[aria-label="Revoke group grant for Design"]').click(),
    );
    expect(view.deletePageGroupGrant).toHaveBeenCalledWith('p', 'g1');
    expect(view.groupRows()).toEqual([]);
    expect(view.find('[data-testid="page-group-grants-error"]').textContent).toBe('Down');
  });

  it('keeps the row and shows why a revoke failed', async () => {
    const view = await open([groupGrant]);
    await view.show(true);
    view.deletePageGroupGrant.mockRejectedValue(new ApiClientError('Down', 503, null));
    await act(async () =>
      view.find<HTMLButtonElement>('[aria-label="Revoke group grant for Design"]').click(),
    );
    expect(view.groupRows()).toEqual([['Design', 'read']]);
    expect(view.find('[data-testid="page-group-grant-error"]').textContent).toBe('Down');
  });

  it('hides the grants of groups when the API refuses a change', async () => {
    const view = await open([groupGrant]);
    await view.show(true);
    expect(view.userRows()).toBe(1);
    const refusal = new ApiClientError('Forbidden', 403, 'forbidden');
    view.setPageGroupGrant.mockRejectedValue(refusal);
    await view.choose('Group', 'g1');
    await view.submit();
    expect(view.groupRows()).toEqual([]);
    expect(view.find('[data-testid="group-grant-status"]').textContent).toBe('Forbidden');
  });
});
