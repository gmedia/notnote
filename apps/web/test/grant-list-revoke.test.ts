import { isValidElement } from 'react';
import type { ReactElement } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiClientError } from '../src/api.js';
import { PageSharingPanel } from '../src/components/page-sharing-panel.js';
import type { PageGrantItem } from '../src/grant-client.js';

/** The hooks of a component and its child, enough to run them without a DOM. */
const hooks = vi.hoisted(() => {
  interface Instance {
    readonly key: string | null;
    readonly slots: unknown[];
    readonly cleanups: unknown[];
  }
  const instances = new Map<string, Instance>();
  let slots: unknown[] = [];
  let cursor = 0;
  let effects: Array<() => unknown> = [];
  return {
    reset: () => instances.clear(),
    /** Like React, a new key at the same place ends the old instance and starts with new state. */
    render: (place: string, key: string | null, component: () => unknown): unknown => {
      let instance = instances.get(place);
      if (instance === undefined || instance.key !== key) {
        for (const cleanup of instance?.cleanups ?? []) {
          if (typeof cleanup === 'function') cleanup();
        }
        instance = { key, slots: [], cleanups: [] };
        instances.set(place, instance);
      }
      slots = instance.slots;
      cursor = 0;
      effects = [];
      const output = component();
      for (const effect of effects) instance.cleanups.push(effect());
      return output;
    },
    useState: (initial: unknown) => {
      const own = slots;
      const slot = cursor++;
      if (!(slot in own)) own[slot] = initial;
      const set = (next: unknown): void => {
        own[slot] = typeof next === 'function' ? next(own[slot]) : next;
      };
      return [own[slot], set];
    },
    useRef: (initial: unknown) => {
      const slot = cursor++;
      if (!(slot in slots)) slots[slot] = { current: initial };
      return slots[slot];
    },
    useEffect: (create: () => unknown) => {
      const slot = cursor++;
      if (slot in slots) return;
      slots[slot] = true;
      effects.push(create);
    },
  };
});

vi.mock('react', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react')>()),
  useState: hooks.useState,
  useRef: hooks.useRef,
  useEffect: hooks.useEffect,
}));

type Props = Readonly<Record<string, unknown>>;
type Component = (props: Props) => unknown;

function findAll(node: unknown, matches: (element: ReactElement<Props>) => boolean) {
  const found: Array<ReactElement<Props>> = [];
  const visit = (item: unknown): void => {
    if (Array.isArray(item)) item.forEach(visit);
    if (!isValidElement<Props>(item)) return;
    if (matches(item)) found.push(item);
    visit(item.props['children']);
  };
  visit(node);
  return found;
}

const grant = (userId: string): PageGrantItem => ({ pageId: 'p', userId, level: 'read' });
const API_CODES = new Map([
  [403, 'forbidden'],
  [404, 'page_not_found'],
]);
const failure = (status: number, code = API_CODES.get(status) ?? null) =>
  new ApiClientError(`status ${status}`, status, code);
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

describe('grant rows', () => {
  const list = vi.fn<() => Promise<readonly PageGrantItem[]>>();
  const remove = vi.fn<() => Promise<void>>();
  const save = vi.fn<() => Promise<PageGrantItem>>();

  beforeEach(() => {
    hooks.reset();
    list.mockReset().mockResolvedValue([grant('bob'), grant('carol')]);
    remove.mockReset().mockResolvedValue(undefined);
    save.mockReset().mockResolvedValue(grant('dave'));
  });

  function show() {
    const createClient = () => ({
      listPageGrants: list,
      deletePageGrant: remove,
      setPageGrant: save,
    });
    const panel = hooks.render('panel', null, () =>
      PageSharingPanel({ workspaceId: 'w', pageId: 'p', subject: 'alice', createClient }),
    );
    const [form] = findAll(panel, ({ type }) => type === 'form');
    const [inner] = findAll(panel, ({ type }) => typeof type === 'function');
    if (form === undefined || inner === undefined) throw new Error('The panel is incomplete');
    const tree = hooks.render('list', inner.key, () => (inner.type as Component)(inner.props));
    const withTestId = (id: string) => findAll(tree, ({ props }) => props['data-testid'] === id);
    return {
      users: withTestId('page-grant-row').map(({ props }) => props['data-user-id']),
      error: withTestId('grant-list-error')[0]?.props['children'],
      revokeErrors: withTestId('grant-list-error').map(({ props }) => [
        props['data-user-id'],
        props['children'],
      ]),
      save: (): void => {
        (form.props['onSubmit'] as (event: object) => void)({ preventDefault: () => {} });
      },
      revoke: (userId: string): void => {
        const button = withTestId('revoke-grant-button').find(
          ({ props }) => props['data-user-id'] === userId,
        );
        (button?.props['onClick'] as () => void)();
      },
    };
  }

  async function open() {
    show();
    await settle();
    const view = show();
    expect(view.users).toEqual(['bob', 'carol']);
    return view;
  }

  it.each([403, 404])('disappear when a revoke gets a %i', async (status) => {
    const view = await open();
    remove.mockRejectedValue(failure(status));
    view.revoke('bob');
    await settle();
    expect(show()).toMatchObject({ users: [], error: `status ${status}` });
  });

  it.each([500, 503, 0])('stay when a revoke gets a %i', async (status) => {
    const view = await open();
    remove.mockRejectedValue(failure(status));
    view.revoke('bob');
    await settle();
    expect(show()).toMatchObject({ users: ['bob', 'carol'], error: `status ${status}` });
  });

  it.each([403, 404])('disappear at once when a save gets a %i', async (status) => {
    const view = await open();
    list.mockReturnValue(new Promise(() => {}));
    save.mockRejectedValue(failure(status));
    view.save();
    await settle();
    expect(show().users).toEqual([]);
  });

  it('show why they are gone when the list is refused too', async () => {
    const view = await open();
    list.mockRejectedValue(failure(403));
    save.mockRejectedValue(failure(403));
    view.save();
    await settle();
    show();
    await settle();
    expect(show()).toMatchObject({ users: [], error: 'status 403' });
  });

  it.each([400, 500, 503, 0])('stay when a save gets a %i', async (status) => {
    const view = await open();
    save.mockRejectedValue(failure(status));
    view.save();
    await settle();
    expect(show().users).toEqual(['bob', 'carol']);
  });

  it('stay when a proxy answers 404 to a save or a revoke', async () => {
    const view = await open();
    save.mockRejectedValue(failure(404, null));
    remove.mockRejectedValue(failure(404, null));
    view.save();
    view.revoke('bob');
    await settle();
    expect(show().users).toEqual(['bob', 'carol']);
  });

  it('lose the revoked row before the list is loaded again', async () => {
    const view = await open();
    list.mockReturnValue(new Promise(() => {}));
    view.revoke('bob');
    await settle();
    expect(show().users).toEqual(['carol']);
  });

  it('do not show a revoked user again when loading the list fails', async () => {
    const view = await open();
    list.mockRejectedValue(failure(500));
    view.revoke('bob');
    await settle();
    expect(show()).toMatchObject({ users: ['carol'], error: 'status 500' });
  });

  it('disappear when the list is forbidden after a successful revoke', async () => {
    const view = await open();
    list.mockRejectedValue(failure(403));
    view.revoke('bob');
    await settle();
    expect(show()).toMatchObject({ users: [], error: 'status 403' });
  });

  it.each([500, 403])('keep the %i of one revoke after another one succeeds', async (status) => {
    const view = await open();
    let finishBob: () => void = () => {};
    remove.mockReturnValueOnce(new Promise((resolve) => (finishBob = () => resolve(undefined))));
    remove.mockRejectedValueOnce(failure(status));
    view.revoke('bob');
    view.revoke('carol');
    await settle();
    expect(show().error).toBe(`status ${status}`);
    list.mockResolvedValue([grant('carol')]);
    finishBob();
    await settle();
    expect(show()).toMatchObject({ users: ['carol'], error: `status ${status}` });

    list.mockResolvedValue([]);
    show().revoke('carol');
    expect(show().error).toBeUndefined();
    await settle();
    expect(show()).toMatchObject({ users: [], error: undefined });
  });

  it('keep the errors of two revokes apart', async () => {
    const view = await open();
    remove.mockRejectedValueOnce(failure(500)).mockRejectedValueOnce(failure(503));
    view.revoke('bob');
    view.revoke('carol');
    await settle();
    expect(show().revokeErrors).toEqual([
      ['bob', 'status 500'],
      ['carol', 'status 503'],
    ]);
  });

  it('do not come back with an answer that is older than the 403', async () => {
    const view = await open();
    let answer: (items: readonly PageGrantItem[]) => void = () => {};
    list.mockReturnValue(new Promise((resolve) => (answer = resolve)));
    view.revoke('bob');
    await settle();
    remove.mockRejectedValue(failure(403));
    show().revoke('carol');
    await settle();
    answer([grant('carol')]);
    await settle();
    expect(show().users).toEqual([]);
  });
});
