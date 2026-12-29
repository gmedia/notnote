import { describe, expect, it } from 'vitest';
import { NotNoteError } from '@notnote/shared';
import { fetchBlockTree } from '../src/index.js';
import type { BlockTree, FetchBlockTreeOptions, NotionBlock } from '../src/index.js';

const PAGE = 'page';

type Lists = ReadonlyMap<string, readonly NotionBlock[]>;

function block(id: string, hasChildren = false, type = 'paragraph'): NotionBlock {
  return { object: 'block', id, type, has_children: hasChildren };
}

function lists(entries: Record<string, readonly NotionBlock[]>): Lists {
  return new Map(Object.entries(entries));
}

function childrenOf(source: Lists, id: string): NotionBlock[] {
  const children = source.get(id);
  if (children === undefined) {
    throw new Error('Unexpected request for the children of ' + id);
  }
  return [...children];
}

function fakeClient(source: Lists) {
  const requests: string[] = [];
  return {
    requests,
    listBlockChildren: async (id: string): Promise<NotionBlock[]> => {
      requests.push(id);
      return childrenOf(source, id);
    },
  };
}

interface HeldRequest {
  readonly id: string;
  readonly answer: () => void;
  readonly fail: (error: unknown) => void;
}

/** Keeps every request open until the test answers it. */
function heldClient(source: Lists) {
  const requests: string[] = [];
  const open: HeldRequest[] = [];
  let highestOpen = 0;
  return {
    requests,
    open,
    highestOpen: () => highestOpen,
    listBlockChildren: (id: string): Promise<NotionBlock[]> =>
      new Promise((resolve, reject) => {
        requests.push(id);
        const close = (): void => {
          open.splice(open.indexOf(held), 1);
        };
        const held: HeldRequest = {
          id,
          answer: () => {
            close();
            resolve(childrenOf(source, id));
          },
          fail: (error) => {
            close();
            reject(error);
          },
        };
        open.push(held);
        highestOpen = Math.max(highestOpen, open.length);
      }),
  };
}

function settle(): Promise<void> {
  return new Promise((resolve) => {
    setImmediate(resolve);
  });
}

async function answerAll(
  client: ReturnType<typeof heldClient>,
  pick: (open: readonly HeldRequest[]) => HeldRequest | undefined,
): Promise<void> {
  await settle();
  for (let held = pick(client.open); held !== undefined; held = pick(client.open)) {
    held.answer();
    await settle();
  }
}

function request(client: ReturnType<typeof heldClient>, id: string): HeldRequest {
  const held = client.open.find((candidate) => candidate.id === id);
  if (held === undefined) {
    throw new Error('No open request for ' + id);
  }
  return held;
}

async function rejectionOf(work: Promise<unknown>): Promise<unknown> {
  try {
    await work;
  } catch (error) {
    return error;
  }
  throw new Error('Expected a rejection');
}

function ids(tree: BlockTree): string[] {
  return tree.nodes.map((node) => node.id);
}

function chain(length: number): Lists {
  const source = new Map<string, readonly NotionBlock[]>();
  for (let level = 1; level <= length; level += 1) {
    const parent = level === 1 ? PAGE : 'b' + String(level - 1);
    source.set(parent, [block('b' + String(level), level < length)]);
  }
  return source;
}

const WIDE = lists({
  [PAGE]: [block('a', true), block('b', true), block('c', true), block('d', true), block('e')],
  a: [block('a1', true), block('a2')],
  b: [block('b1')],
  c: [block('c1', true)],
  d: [block('d1'), block('d2')],
  a1: [block('a1x')],
  c1: [block('c1x'), block('c1y')],
});
const WIDE_ORDER = 'a a1 a1x a2 b b1 c c1 c1x c1y d d1 d2 e'.split(' ');

describe('fetchBlockTree result', () => {
  it('lists nodes in document order with parent, position, depth and the client object', async () => {
    const top = block('top', true, 'toggle');
    const inner = block('inner', true, 'column_list');
    const leaf = block('leaf');
    const last = block('last');
    const client = fakeClient(
      lists({ [PAGE]: [top, last], top: [block('first'), inner], inner: [leaf] }),
    );

    const tree = await fetchBlockTree(client, PAGE);

    expect(tree).toEqual({
      nodes: [
        { id: 'top', parentId: null, position: 0, depth: 1, block: top },
        { id: 'first', parentId: 'top', position: 0, depth: 2, block: block('first') },
        { id: 'inner', parentId: 'top', position: 1, depth: 2, block: inner },
        { id: 'leaf', parentId: 'inner', position: 0, depth: 3, block: leaf },
        { id: 'last', parentId: null, position: 1, depth: 1, block: last },
      ],
      skipped: [],
    });
    expect(tree.nodes[0]?.block).toBe(top);
    expect(tree.nodes[3]?.block).toBe(leaf);
  });

  it('returns an empty tree for an empty page', async () => {
    const client = fakeClient(lists({ [PAGE]: [] }));
    expect(await fetchBlockTree(client, PAGE)).toEqual({ nodes: [], skipped: [] });
    expect(client.requests).toEqual([PAGE]);
  });

  it('requests children only when has_children is true', async () => {
    const client = fakeClient(lists({ [PAGE]: [block('a'), block('b', true)], b: [block('c')] }));
    await fetchBlockTree(client, PAGE);
    expect(client.requests).toEqual([PAGE, 'b']);
  });
});

describe('fetchBlockTree skipped children', () => {
  it('keeps separate pages and unsupported blocks but does not request their children', async () => {
    const client = fakeClient(
      lists({
        [PAGE]: [
          block('sub', true, 'child_page'),
          block('db', true, 'child_database'),
          block('odd', true, 'unsupported'),
          block('empty-sub', false, 'child_page'),
          block('empty-odd', false, 'unsupported'),
        ],
      }),
    );

    const tree = await fetchBlockTree(client, PAGE);

    expect(client.requests).toEqual([PAGE]);
    expect(ids(tree)).toEqual(['sub', 'db', 'odd', 'empty-sub', 'empty-odd']);
    expect(tree.skipped).toEqual([
      { id: 'sub', reason: 'separate_page' },
      { id: 'db', reason: 'separate_page' },
      { id: 'odd', reason: 'unsupported' },
    ]);
  });

  it('stops at maxDepth and reports only blocks that have children', async () => {
    const client = fakeClient(
      lists({ [PAGE]: [block('a', true), block('b')], a: [block('a1', true), block('a2')] }),
    );
    const tree = await fetchBlockTree(client, PAGE, { maxDepth: 2 });
    expect(ids(tree)).toEqual(['a', 'a1', 'a2', 'b']);
    expect(tree.skipped).toEqual([{ id: 'a1', reason: 'max_depth' }]);
    expect(client.requests).toEqual([PAGE, 'a']);

    const topOnly = await fetchBlockTree(client, PAGE, { maxDepth: 1 });
    expect(ids(topOnly)).toEqual(['a', 'b']);
    expect(topOnly.skipped).toEqual([{ id: 'a', reason: 'max_depth' }]);
  });

  it('uses a default maxDepth of 50', async () => {
    const complete = await fetchBlockTree(fakeClient(chain(50)), PAGE);
    expect(complete.nodes).toHaveLength(50);
    expect(complete.skipped).toEqual([]);

    const cut = await fetchBlockTree(fakeClient(chain(51)), PAGE);
    expect(cut.nodes).toHaveLength(50);
    expect(cut.skipped).toEqual([{ id: 'b50', reason: 'max_depth' }]);
  });

  it('ends at the first children list that does not fit into maxBlocks', async () => {
    const source = lists({
      [PAGE]: [block('a', true), block('b', true), block('c', true)],
      a: [block('a1', true)],
      b: [block('b1'), block('b2')],
      c: [block('c1')],
    });
    for (const concurrency of [1, 2, 3, 10]) {
      const tree = await fetchBlockTree(fakeClient(source), PAGE, { maxBlocks: 5, concurrency });
      expect(ids(tree)).toEqual(['a', 'a1', 'b', 'c']);
      expect(tree.skipped).toEqual([
        { id: 'a1', reason: 'max_blocks' },
        { id: 'b', reason: 'max_blocks' },
        { id: 'c', reason: 'max_blocks' },
      ]);
    }
  });

  it('sends no further request when maxBlocks is reached exactly', async () => {
    const source = lists({ [PAGE]: [block('a', true), block('b')], a: [block('a1')] });
    const full = fakeClient(source);
    const cut = await fetchBlockTree(full, PAGE, { maxBlocks: 2 });
    expect(ids(cut)).toEqual(['a', 'b']);
    expect(cut.skipped).toEqual([{ id: 'a', reason: 'max_blocks' }]);
    expect(full.requests).toEqual([PAGE]);

    const complete = await fetchBlockTree(fakeClient(source), PAGE, { maxBlocks: 3 });
    expect(ids(complete)).toEqual(['a', 'a1', 'b']);
    expect(complete.skipped).toEqual([]);
  });

  it('uses a default maxBlocks of 100,000 and reports a page that does not fit', async () => {
    const blocks = Array.from({ length: 100_000 }, (_, index) => block('b' + String(index)));
    const complete = await fetchBlockTree(fakeClient(lists({ [PAGE]: blocks })), PAGE);
    expect(complete.nodes).toHaveLength(100_000);
    expect(complete.skipped).toEqual([]);

    const tooMany = lists({ [PAGE]: [...blocks, block('extra')] });
    expect(await fetchBlockTree(fakeClient(tooMany), PAGE)).toEqual({
      nodes: [],
      skipped: [{ id: PAGE, reason: 'max_blocks' }],
    });
  });

  it('does not follow a block that is its own ancestor', async () => {
    const client = fakeClient(
      lists({
        [PAGE]: [block('a', true)],
        a: [block('b', true)],
        b: [block('a', true), block('b', true), block(PAGE, true), block('c')],
      }),
    );
    const tree = await fetchBlockTree(client, PAGE);
    expect(ids(tree)).toEqual(['a', 'b', 'a', 'b', PAGE, 'c']);
    expect(tree.skipped).toEqual([
      { id: 'a', reason: 'cycle' },
      { id: 'b', reason: 'cycle' },
      { id: PAGE, reason: 'cycle' },
    ]);
    expect(client.requests).toEqual([PAGE, 'a', 'b']);
  });

  it('finds a cycle when the page ID has no dashes and the block ID has them', async () => {
    const dashed = '01234567-89ab-cdef-0123-456789abcdef';
    const compact = dashed.replaceAll('-', '').toUpperCase();
    const client = fakeClient(lists({ [compact]: [block(dashed, true)] }));
    const tree = await fetchBlockTree(client, compact);
    expect(tree.skipped).toEqual([{ id: dashed, reason: 'cycle' }]);
    expect(client.requests).toEqual([compact]);
  });

  it('compares IDs that are not UUIDs exactly', async () => {
    const client = fakeClient(
      lists({
        [PAGE]: [block('a-b', true)],
        'a-b': [block('ab', true)],
        ab: [block('A-B', true)],
        'A-B': [block('end')],
      }),
    );
    const tree = await fetchBlockTree(client, PAGE);
    expect(ids(tree)).toEqual(['a-b', 'ab', 'A-B', 'end']);
    expect(tree.skipped).toEqual([]);
  });

  it('reports the type before a cycle, and a cycle before maxDepth', async () => {
    const client = fakeClient(
      lists({
        [PAGE]: [block('a', true)],
        a: [block('a', true, 'unsupported'), block('a', true, 'child_page'), block('a', true)],
      }),
    );
    const tree = await fetchBlockTree(client, PAGE, { maxDepth: 2 });
    expect(tree.skipped).toEqual([
      { id: 'a', reason: 'unsupported' },
      { id: 'a', reason: 'separate_page' },
      { id: 'a', reason: 'cycle' },
    ]);
    expect(client.requests).toEqual([PAGE, 'a']);
  });

  it('reads a synced copy next to its original, although the IDs repeat', async () => {
    const original = { ...block('original', true, 'synced_block'), synced_block: {} };
    const copy = {
      ...block('copy', true, 'synced_block'),
      synced_block: { synced_from: { block_id: 'original' } },
    };
    const shared = [block('shared', true)];
    const client = fakeClient(
      lists({
        [PAGE]: [original, copy],
        original: shared,
        copy: shared,
        shared: [block('text')],
      }),
    );
    const tree = await fetchBlockTree(client, PAGE);
    expect(tree.nodes.map((node) => [node.id, node.parentId, node.depth])).toEqual([
      ['original', null, 1],
      ['shared', 'original', 2],
      ['text', 'shared', 3],
      ['copy', null, 1],
      ['shared', 'copy', 2],
      ['text', 'shared', 3],
    ]);
    expect(tree.skipped).toEqual([]);
  });
});

describe('fetchBlockTree options', () => {
  it.each(['maxDepth', 'maxBlocks', 'concurrency'] as const)(
    'rejects a %s that is not a positive integer',
    async (name) => {
      for (const value of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
        const client = fakeClient(WIDE);
        const options: FetchBlockTreeOptions = { [name]: value };
        const error = await rejectionOf(fetchBlockTree(client, PAGE, options));
        expect(error).toBeInstanceOf(NotNoteError);
        expect(error).toMatchObject({ code: 'invalid_options' });
        expect(client.requests).toEqual([]);
      }
    },
  );
});

describe('fetchBlockTree errors', () => {
  it.each([
    ['no id', { type: 'paragraph', has_children: false }],
    ['no type', { id: 'x', has_children: false }],
    ['a type that is not a string', { id: 'x', type: 7, has_children: false }],
    ['no has_children', { id: 'x', type: 'paragraph' }],
    ['a has_children that is not a boolean', { id: 'x', type: 'paragraph', has_children: 'true' }],
  ])('rejects a block with %s', async (_, broken: NotionBlock) => {
    const client = fakeClient(lists({ [PAGE]: [block('a', true)], a: [block('ok'), broken] }));
    const error = await rejectionOf(fetchBlockTree(client, PAGE));
    expect(error).toBeInstanceOf(NotNoteError);
    expect(error).toMatchObject({ code: 'invalid_response' });
  });

  it('passes a client error on unchanged and starts no further request', async () => {
    const client = heldClient(WIDE);
    const work = rejectionOf(fetchBlockTree(client, PAGE, { concurrency: 2 }));
    await settle();
    request(client, PAGE).answer();
    await settle();
    expect(client.requests).toEqual([PAGE, 'a', 'b']);

    const failure = new NotNoteError('http_error', 'Notion request failed with HTTP 404');
    request(client, 'b').fail(failure);
    expect(await work).toBe(failure);

    request(client, 'a').answer();
    await settle();
    expect(client.requests).toEqual([PAGE, 'a', 'b']);
  });
});

describe('fetchBlockTree concurrency', () => {
  it.each([
    [undefined, 3],
    [1, 1],
    [2, 2],
    [4, 4],
  ])('with concurrency %s runs at most %i requests at the same time', async (limit, highest) => {
    const client = heldClient(WIDE);
    const work = fetchBlockTree(client, PAGE, limit === undefined ? {} : { concurrency: limit });
    await answerAll(client, (open) => open.at(0));
    expect(ids(await work)).toEqual(WIDE_ORDER);
    expect(client.highestOpen()).toBe(highest);
  });

  it('gives the same result and requests when the answers finish in reverse order', async () => {
    for (const options of [{}, { maxBlocks: 9 }, { maxDepth: 2 }]) {
      const forward = heldClient(WIDE);
      const forwardWork = fetchBlockTree(forward, PAGE, options);
      await answerAll(forward, (open) => open.at(0));

      const reverse = heldClient(WIDE);
      const reverseWork = fetchBlockTree(reverse, PAGE, options);
      await answerAll(reverse, (open) => open.at(-1));

      expect(await reverseWork).toEqual(await forwardWork);
      expect(reverse.requests).toEqual(forward.requests);
      expect(reverse.highestOpen()).toBe(3);
    }
  });
});

describe('fetchBlockTree signal', () => {
  it('sends no request when the signal is already aborted', async () => {
    const client = fakeClient(WIDE);
    const reason = new Error('stopped before the start');
    const signal = AbortSignal.abort(reason);
    expect(await rejectionOf(fetchBlockTree(client, PAGE, { signal }))).toBe(reason);
    expect(client.requests).toEqual([]);
  });

  it('rejects at once while requests are open and starts no further request', async () => {
    const client = heldClient(WIDE);
    const controller = new AbortController();
    const work = rejectionOf(fetchBlockTree(client, PAGE, { signal: controller.signal }));
    await settle();
    request(client, PAGE).answer();
    await settle();
    expect(client.requests).toEqual([PAGE, 'a', 'b', 'c']);

    const reason = new Error('stopped by the user');
    controller.abort(reason);
    expect(await work).toBe(reason);

    request(client, 'a').answer();
    request(client, 'b').answer();
    request(client, 'c').fail(new Error('late failure'));
    await settle();
    expect(client.requests).toEqual([PAGE, 'a', 'b', 'c']);
  });

  it('leaves no unhandled rejection when every open request fails after the abort', async () => {
    const unhandled: unknown[] = [];
    const record = (error: unknown): void => {
      unhandled.push(error);
    };
    process.on('unhandledRejection', record);
    try {
      const client = heldClient(WIDE);
      const controller = new AbortController();
      const work = rejectionOf(fetchBlockTree(client, PAGE, { signal: controller.signal }));
      await settle();
      request(client, PAGE).answer();
      await settle();

      const reason = new Error('stopped by the user');
      controller.abort(reason);
      expect(await work).toBe(reason);

      for (const id of ['a', 'b', 'c']) {
        request(client, id).fail(new Error('late failure of ' + id));
      }
      await settle();
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', record);
    }
  });

  it('stops when the client itself triggers the abort', async () => {
    const controller = new AbortController();
    const reason = new Error('stopped inside a request');
    const requests: string[] = [];
    const client = {
      listBlockChildren: async (id: string): Promise<NotionBlock[]> => {
        requests.push(id);
        if (id === 'a') {
          controller.abort(reason);
        }
        return childrenOf(WIDE, id);
      },
    };
    const work = fetchBlockTree(client, PAGE, { signal: controller.signal });
    expect(await rejectionOf(work)).toBe(reason);
    expect(requests).toEqual([PAGE, 'a']);
  });

  it('completes when the signal is never aborted', async () => {
    const { signal } = new AbortController();
    expect(ids(await fetchBlockTree(fakeClient(WIDE), PAGE, { signal }))).toEqual(WIDE_ORDER);
  });
});

describe('fetchBlockTree depth', () => {
  it('reads a chain of 5,000 nested blocks without a stack overflow', async () => {
    const tree = await fetchBlockTree(fakeClient(chain(5000)), PAGE, { maxDepth: 5000 });
    expect(tree.nodes).toHaveLength(5000);
    expect(tree.nodes.at(-1)).toMatchObject({ id: 'b5000', parentId: 'b4999', depth: 5000 });
    expect(tree.skipped).toEqual([]);
  });
});
