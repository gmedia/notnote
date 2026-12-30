import { describe, expect, it } from 'vitest';
import { NotNoteError } from '@notnote/shared';
import { createNotionClient, runImport } from '../src/index.js';
import type {
  ImportIssue,
  ImportProgress,
  ImportRecord,
  ImportResult,
  ImportSource,
  ImportTarget,
  NotionBlock,
  NotionObject,
  RunImportOptions,
} from '../src/index.js';

const EDITED = '2026-01-02T03:04:00.000Z';
const NOW = Date.parse('2026-02-03T04:05:06.000Z');
const UNREADABLE = page(29);
const UNKNOWN = uuid('f', 1);
const COVER = 'https://images.example/cover.png';
const NO_ROW_ICON = 'row_icon: the import cannot set the icon of a database row yet';
const NO_ROW_COVER = 'row_cover: the import cannot set the cover of a database row yet';
const ICON_IMAGE = 'unsupported_icon: external, the icon of a page can only be an emoji';
const HOSTED_COVER = 'cover_not_downloaded: Notion hosts the file, and its address expires';
const LEFT_OUT = ['relation', 'rollup', 'formula', 'people', 'files'];

function uuid(kind: string, index: number): string {
  return `${kind.repeat(8)}-0000-4000-8000-${String(index).padStart(12, '0')}`;
}

function page(index: number): string {
  return uuid('a', index);
}

function database(index: number): string {
  return uuid('b', index);
}

function row(index: number): string {
  return uuid('c', index);
}

function blockId(owner: string, index: number): string {
  return `${owner.slice(0, 8)}-${String(index).padStart(4, '0')}-4000-9000-${owner.slice(-12)}`;
}

function compact(id: string): string {
  return id.replaceAll('-', '');
}

function text(content: string, href: string | null = null): object {
  const annotations = {
    bold: false,
    italic: false,
    strikethrough: false,
    underline: false,
    code: false,
    color: 'default',
  };
  return { type: 'text', plain_text: content, href, annotations };
}

function block(id: string, type: string, content: object, hasChildren = false): NotionBlock {
  return { object: 'block', id, type, has_children: hasChildren, [type]: content };
}

function paragraph(id: string, content: string, href: string | null = null): NotionBlock {
  return block(id, 'paragraph', { rich_text: [text(content, href)] });
}

function below(type: 'page_id' | 'database_id' | 'block_id', id: string): object {
  return { type, [type]: id };
}

const EMOJI_ICON = { type: 'emoji', emoji: '🚀' };
const IMAGE = { type: 'external', external: { url: COVER } };

/** Has another signature each time, as an address of Notion has. */
function hostedFile(signature: number): object {
  const url = `https://files.example/cover.png?signature=${signature}`;
  return { type: 'file', file: { url, expiry_time: EDITED } };
}

/** Pages 10 and 11 have a look. The other objects of the workspace get theirs in `createWorkspace`. */
function pageLook(index: number): object {
  if (index === 10) {
    return { icon: EMOJI_ICON, cover: IMAGE };
  }
  return index === 11 ? { icon: IMAGE, cover: hostedFile(1) } : { icon: null, cover: null };
}

interface Workspace {
  readonly objects: NotionObject[];
  readonly rows: Map<string, NotionObject[]>;
  readonly children: Map<string, NotionBlock[]>;
}

/** Pages 20 to 24 and database 1 are inside blocks. Page 25 is in a row. */
function pageParent(index: number): object {
  if (index === 0) {
    return { type: 'workspace', workspace: true };
  }
  if (index >= 20 && index <= 24) {
    return below('block_id', blockId(page(index - 20), 1));
  }
  return below('page_id', index === 25 ? row(3) : page(Math.floor((index - 1) / 3)));
}

/** 30 pages, 2 databases and 50 rows. Every page links to the next one with a path. */
function createWorkspace(): Workspace {
  const objects: NotionObject[] = [];
  const children = new Map<string, NotionBlock[]>();
  const rows = new Map<string, NotionObject[]>([
    [database(0), []],
    [database(1), []],
  ]);
  const common = { archived: false, in_trash: false, last_edited_time: EDITED };

  for (let index = 0; index < 30; index += 1) {
    const id = page(index);
    const title = [text(`Page ${index}`)];
    const parent = pageParent(index);
    const properties = { title: { id: 'title', type: 'title', title } };
    objects.push({ ...common, ...pageLook(index), object: 'page', id, parent, properties });
    children.set(id, [
      paragraph(blockId(id, 0), 'next', `/${compact(page((index + 1) % 30))}`),
      block(blockId(id, 1), 'toggle', { rich_text: [text('more')] }, true),
    ]);
    const inside = index < 5 ? [page(index + 20)] : [];
    children.set(blockId(id, 1), [
      paragraph(blockId(id, 2), 'web', 'https://example.com/'),
      ...inside.map((child) => block(child, 'child_page', { title: `Page ${20 + index}` }, true)),
    ]);
  }
  children.get(page(6))?.push(
    block(blockId(page(6), 3), 'link_to_page', { type: 'page_id', page_id: row(7) }),
    paragraph(blockId(page(6), 4), 'gone', `https://www.notion.so/Gone-${compact(UNKNOWN)}`),
    block(blockId(page(6), 5), 'image', {
      type: 'file',
      file: { url: 'https://files.example/a.png', expiry_time: EDITED },
    }),
    block(blockId(page(6), 6), 'unsupported', {}),
    paragraph(blockId(page(6), 7), 'part', `https://www.notion.so/${compact(row(1))}#abc`),
  );

  for (let index = 0; index < 2; index += 1) {
    const id = database(index);
    const parent = index === 0 ? below('page_id', page(1)) : below('block_id', blockId(page(2), 1));
    const types = ['title', 'rich_text', 'url', ...LEFT_OUT];
    const properties = Object.fromEntries(types.map((type) => [`My ${type}`, { type }]));
    const title = [text(`Database ${index}`)];
    const look = index === 0 ? { icon: EMOJI_ICON, cover: IMAGE } : {};
    objects.push({ ...common, ...look, object: 'database', id, parent, title, properties });
  }
  for (let index = 0; index < 50; index += 1) {
    const id = row(index);
    const owner = database(index < 30 ? 0 : 1);
    const link = index % 10 === 0 ? `https://www.notion.so/${compact(page(index / 10))}` : null;
    const properties = {
      'My title': { type: 'title', title: [text(`Row ${index}`)] },
      'My rich_text': { type: 'rich_text', rich_text: [text('note')] },
      'My url': { type: 'url', url: link },
      'My relation': { type: 'relation', relation: [{ id: row(0) }], has_more: false },
    };
    const parent = below('database_id', owner);
    // The search does not list row 49.
    const look = index === 7 || index === 49 ? { icon: EMOJI_ICON, cover: IMAGE } : {};
    const object: NotionObject = { ...common, ...look, object: 'page', id, parent, properties };
    rows.get(owner)?.push(object);
    // The search does not know the last row.
    if (index < 49) {
      objects.push(object);
    }
    children.set(id, [paragraph(blockId(id, 0), `About row ${index}`)]);
  }
  return { objects, rows, children };
}

function pause(): Promise<void> {
  return new Promise((resolve) => {
    setImmediate(resolve);
  });
}

/** Counts the calls that run at the same time. */
function createGauge() {
  let active = 0;
  const gauge = {
    highest: 0,
    track: async <T>(work: () => T): Promise<T> => {
      active += 1;
      gauge.highest = Math.max(gauge.highest, active);
      try {
        await pause();
        return work();
      } finally {
        active -= 1;
      }
    },
  };
  return gauge;
}

function createSource(workspace: Workspace) {
  const gauge = createGauge();
  const requests: string[] = [];
  const source: ImportSource = {
    search: () => gauge.track(() => workspace.objects),
    retrieveDatabase: (id) =>
      gauge.track(() => {
        const found = workspace.objects.find((object) => object.id === id);
        if (found === undefined) {
          throw new Error('no database');
        }
        return found;
      }),
    queryDatabase: (id) => gauge.track(() => workspace.rows.get(id) ?? []),
    listBlockChildren: (id) =>
      gauge.track(() => {
        requests.push(id);
        const found = workspace.children.get(id);
        if (id === UNREADABLE || found === undefined) {
          throw new NotNoteError('http_error', `cannot read ${id}`);
        }
        return found;
      }),
  };
  return { source, gauge, requests };
}

type Hook = (call: string, count: number) => void;

/** Has the same IDs in every run, so two targets can be compared. A repeated key is an update. */
function createTarget() {
  const gauge = createGauge();
  const objects = new Map<string, Map<string, unknown>>();
  const calls: string[] = [];
  const hooks: { before: Hook; after: Hook } = { before: () => {}, after: () => {} };
  let repeated = 0;

  const call = <T>(name: string, work: () => T): Promise<T> =>
    gauge.track(() => {
      calls.push(name);
      const count = calls.length;
      hooks.before(name, count);
      const answer = work();
      hooks.after(name, count);
      return answer;
    });
  const create = (kind: string, key: string, content: object): string => {
    const id = `${kind}-${key}`;
    repeated += objects.has(id) ? 1 : 0;
    objects.set(id, new Map([...(objects.get(id) ?? []), ...Object.entries(content)]));
    return id;
  };
  const change = (id: string, name: string, value: unknown): void => {
    const object = objects.get(id);
    if (object === undefined) {
      throw new Error(`no object ${id}`);
    }
    if (value === null) {
      object.delete(name);
    } else {
      object.set(name, value);
    }
  };

  const target: ImportTarget = {
    createPage: ({ key, ...content }) =>
      call(`createPage ${key}`, () => ({ id: create('page', key, content) })),
    createDatabase: ({ key, ...content }) =>
      call(`createDatabase ${key}`, () => ({ id: create('database', key, content) })),
    addProperty: ({ databaseId, name, type }) =>
      call(`addProperty ${name}`, () => change(databaseId, `column ${name}`, type)),
    addRow: ({ key, databaseId, values }) =>
      call(`addRow ${key}`, () => {
        create('page', key, {});
        const id = create('row', key, { databaseId });
        values.forEach((value, name) => change(id, `value ${name}`, value));
        return { id, pageId: `page-${key}` };
      }),
    updateRow: ({ rowId, values }) =>
      call(`updateRow ${rowId}`, () => {
        values.forEach((value, name) => change(rowId, `value ${name}`, value));
      }),
    writePageDocument: ({ pageId, document }) =>
      call(`writePageDocument ${pageId}`, () => change(pageId, 'document', document)),
    urlOf: ({ kind, id }) => `https://notnote.example/${kind}/${id}`,
  };
  const state = (): unknown =>
    [...objects].map(([id, object]) => [id, [...object].sort(byKey)]).sort(byKey);
  return { target, objects, calls, hooks, gauge, state, repeated: () => repeated };
}

function byKey(a: readonly unknown[], b: readonly unknown[]): number {
  return String(a[0]) < String(b[0]) ? -1 : 1;
}

/** Keeps the records as JSON, as a real store would. */
function createStore() {
  const records = new Map<string, string>();
  return {
    records,
    load: async (): Promise<ImportRecord[]> =>
      [...records.values()].map((json) => JSON.parse(json)),
    save: async (record: ImportRecord): Promise<void> => {
      await pause();
      records.set(`${record.pass} ${record.objectKey}`, JSON.stringify(record));
    },
  };
}

function setUp(workspace = createWorkspace()) {
  const from = createSource(workspace);
  const to = createTarget();
  const store = createStore();
  const start = (options: Partial<RunImportOptions> = {}): Promise<ImportResult> =>
    runImport({
      source: from.source,
      target: to.target,
      checkpoints: store,
      clock: () => NOW,
      ...options,
    });
  return { workspace, from, to, store, start };
}

function issuesOf(result: ImportResult, id: string): ImportIssue[] {
  return result.issues.filter((issue) => issue.id === id);
}

function countCreations(calls: readonly string[]): number {
  return calls.filter((call) => /^(create|add)/.test(call)).length;
}

async function errorOf(work: Promise<unknown>): Promise<unknown> {
  return work.then(
    () => undefined,
    (error: unknown) => error,
  );
}

/** Mulberry32 */
function createRandom(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
  };
}

describe('runImport', () => {
  it('imports a workspace in three passes with honest numbers', async () => {
    const { to, start } = setUp();
    const result = await start();

    expect(result.report).toEqual({
      pagesTotal: 82,
      pagesImported: 81,
      // 29 pages with 3 blocks, 5 child pages, 5 extra blocks and 50 rows.
      blocksTotal: 147,
      // Without the link to a page and the placeholder.
      blocksNative: 145,
      blocksPlaceholder: 2,
      // 29 to the next page, 29 to the web, 5 child pages, 3 on page 6 and 5 in columns.
      linksTotal: 71,
      linksResolved: 70,
      relationsTotal: 50,
      relationsValid: 0,
      unsupported: expect.arrayContaining([
        'column "My people", unsupported_type: people',
        'file_not_downloaded',
        'link_target_not_imported',
        'no_editor_node: link_to_page',
      ]),
      generatedAt: '2026-02-03T04:05:06.000Z',
    });
    expect(to.repeated()).toBe(0);
    expect(countCreations(to.calls)).toBe(30 + 2 + 4 + 50);

    const parents = [20, 25, 4].map((index) =>
      to.objects.get(`page-${compact(page(index))}`)?.get('parentId'),
    );
    expect(parents).toEqual([page(0), row(3), page(1)].map((id) => `page-${compact(id)}`));
    expect(to.objects.get(`database-${compact(database(1))}`)?.get('parentId')).toBe(
      `page-${compact(page(2))}`,
    );
  });

  it('creates parents first and finishes each pass before the next one', async () => {
    const { to, start } = setUp();
    const passes: number[] = [];
    to.hooks.after = (call) => {
      const isWrite = call.startsWith('writePageDocument') || call.startsWith('updateRow');
      passes.push(isWrite ? 2 : 1);
    };
    const parentExists: boolean[] = [];
    const { createPage } = to.target;
    await start({
      target: {
        ...to.target,
        createPage: (input) => {
          parentExists.push(input.parentId === null || to.objects.has(input.parentId));
          return createPage(input);
        },
      },
    });
    expect(parentExists).toHaveLength(30);
    expect(parentExists).not.toContain(false);
    expect(passes).toEqual([...passes].sort());
  });

  it('replaces links to Notion pages in texts, blocks and columns', async () => {
    const { to, start } = setUp();
    const result = await start();
    const written = JSON.stringify(to.state());
    const pageSix = JSON.stringify(to.objects.get(`page-${compact(page(6))}`)?.get('document'));

    expect(written.split('notion.so')).toHaveLength(2);
    expect(pageSix).toContain(`https://www.notion.so/Gone-${compact(UNKNOWN)}`);
    expect(pageSix).toContain(`https://notnote.example/page/page-${compact(page(7))}`);
    expect(pageSix).toContain('[Row 7]');
    const pageZero = JSON.stringify(to.objects.get(`page-${compact(page(0))}`)?.get('document'));
    expect(pageZero).toContain(
      JSON.stringify({ pageId: `page-${compact(page(20))}`, title: 'Page 20' }),
    );
    expect(to.objects.get(`row-${compact(row(20))}`)?.get('value My url')).toBe(
      `https://notnote.example/page/page-${compact(page(2))}`,
    );
    expect(issuesOf(result, page(6))).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ step: 'links', part: compact(UNKNOWN), kind: 'left_out' }),
        expect.objectContaining({ part: blockId(page(6), 7), reason: 'link_to_block' }),
        expect.objectContaining({ part: blockId(page(6), 5), reason: 'file_not_downloaded' }),
        expect.objectContaining({ part: blockId(page(6), 6), kind: 'left_out' }),
      ]),
    );
  });

  it('lists the columns that are left out and the page that cannot be read', async () => {
    const result = await setUp().start();
    for (const id of [database(0), database(1)]) {
      expect(issuesOf(result, id)).toEqual(
        LEFT_OUT.map((type) => ({
          id,
          step: 'columns',
          kind: 'left_out',
          part: `My ${type}`,
          reason: `unsupported_type: ${type}`,
        })),
      );
    }
    expect(result.issues.filter(({ kind }) => kind === 'failed')).toEqual([
      {
        id: UNREADABLE,
        step: 'contents',
        kind: 'failed',
        part: null,
        reason: `cannot read ${UNREADABLE}`,
      },
    ]);
  });

  it('reports a formula that has a translation and does not send it to the target', async () => {
    const { workspace, to, start } = setUp();
    const index = workspace.objects.findIndex(({ id }) => id === database(0));
    const properties = {
      'My title': { type: 'title' },
      'My formula': { type: 'formula', formula: { expression: 'length(prop("My title"))' } },
    };
    workspace.objects[index] = { ...workspace.objects[index], properties };
    const result = await start();

    expect(issuesOf(result, database(0))).toEqual([
      {
        id: database(0),
        step: 'columns',
        kind: 'left_out',
        part: 'My formula',
        reason: 'unsupported_type: formula',
      },
    ]);
    expect(to.calls).not.toContain('addProperty My formula');
    expect(to.calls.filter((call) => call.startsWith('addRow'))).toHaveLength(50);
    expect(result.issues.filter(({ part }) => part === 'My formula')).toHaveLength(2);
  });

  it('has the same result after a stop at every single call to the target', async () => {
    const expected = setUp();
    const result = await expected.start();
    const total = expected.to.calls.length;
    expect(total).toBeGreaterThan(190);

    for (let stopAt = 1; stopAt <= total; stopAt += 1) {
      const { to, start } = setUp();
      const controller = new AbortController();
      const reason = new Error('stop');
      to.hooks.after = (_call, count) => {
        if (count === stopAt) {
          controller.abort(reason);
        }
      };
      const stopped = await errorOf(start({ signal: controller.signal }));
      // The last calls can end the import before it looks at the signal again.
      expect(stopped === reason || (stopped === undefined && stopAt > total - 3)).toBe(true);
      expect(to.calls.length).toBeLessThanOrEqual(stopAt + 2);

      expect(await start()).toEqual(result);
      expect(to.repeated()).toBe(0);
      expect(countCreations(to.calls)).toBe(countCreations(expected.to.calls));
      expect(to.state()).toEqual(expected.to.state());
    }
  }, 120_000);

  it('has the same result when each run makes only one more call', async () => {
    const expected = setUp();
    const result = await expected.start();
    const { to, start } = setUp();

    let last: unknown;
    for (let runs = 0; runs < 400 && !isResult(last); runs += 1) {
      const controller = new AbortController();
      to.hooks.after = () => controller.abort(new Error('stop'));
      last = await start({ signal: controller.signal }).catch((error: unknown) => error);
    }
    expect(last).toEqual(result);
    expect(to.repeated()).toBe(0);
    expect(to.state()).toEqual(expected.to.state());
  }, 120_000);

  it('creates nothing twice when the answer of a call is lost', async () => {
    const expected = setUp();
    const result = await expected.start();
    for (let lostAt = 1; lostAt <= expected.to.calls.length; lostAt += 3) {
      const { to, start } = setUp();
      to.hooks.after = (_call, count) => {
        if (count === lostAt) {
          throw new NotNoteError('network_error', 'connection lost');
        }
      };
      expect(await errorOf(start())).toMatchObject({ code: 'import_stopped' });
      expect(await start()).toEqual(result);
      expect(to.repeated()).toBeLessThanOrEqual(2);
      expect(to.state()).toEqual(expected.to.state());
    }
  }, 120_000);

  it.each(Array.from({ length: 40 }, (_, index) => index + 1))(
    'goes on when the target fails at random with seed %i',
    async (seed) => {
      const { to, start } = setUp();
      const random = createRandom(seed);
      const failAtRandom = (call: string): void => {
        if (random() < 0.12) {
          throw new Error(`random failure of ${call}`);
        }
      };
      to.hooks.before = failAtRandom;
      to.hooks.after = failAtRandom;
      const progress: ImportProgress[] = [];
      const first = await start({ onProgress: (counts) => progress.push(counts) });

      const failed = new Set(
        first.issues.filter(({ kind }) => kind === 'failed').map(({ id }) => id),
      );
      expect(failed.size).toBeGreaterThan(5);
      // Only its database lists the last row, so nobody knows about it if the database failed.
      const isRowKnown = to.objects.has(`page-${compact(row(49))}`) || failed.has(row(49));
      expect(first.report.pagesTotal).toBe(isRowKnown ? 82 : 81);
      expect(first.report.pagesImported).toBeLessThan(81);
      expect(first.report.pagesImported).toBeGreaterThanOrEqual(81 - failed.size);
      for (const pass of [1, 2, 3]) {
        const last = progress.filter((counts) => counts.pass === pass).at(-1);
        expect((last?.completed ?? 0) + (last?.failed ?? 0)).toBe(last?.total);
      }

      to.hooks.before = () => {};
      to.hooks.after = () => {};
      const expected = setUp();
      const result = await expected.start();
      expect(await start()).toEqual(result);
      expect(to.state()).toEqual(expected.to.state());
    },
  );

  it('reports every row of a database that cannot be read, and imports the rest', async () => {
    const { from, start } = setUp();
    const { retrieveDatabase } = from.source;
    const result = await start({
      source: {
        ...from.source,
        retrieveDatabase: async (id) => {
          if (id === database(0)) {
            throw new Error('no access');
          }
          return retrieveDatabase(id);
        },
      },
    });
    expect(issuesOf(result, database(0))).toEqual([
      expect.objectContaining({ step: 'create', kind: 'failed', reason: 'no access' }),
    ]);
    expect(issuesOf(result, row(5))).toEqual([
      expect.objectContaining({ step: 'rows', kind: 'failed' }),
    ]);
    expect(issuesOf(result, page(25))).toContainEqual(
      expect.objectContaining({ part: row(3), reason: 'not_in_its_parent' }),
    );
    expect(result.report).toMatchObject({ pagesTotal: 82, pagesImported: 50 });
  });

  it.each([
    ['a wrong token', Object.assign(new Error('no'), { status: 401 })],
    ['a target that is not reachable', new NotNoteError('target_unreachable', 'no')],
  ])('stops at %s and keeps the checkpoints', async (_name, failure) => {
    const { to, store, start } = setUp();
    to.hooks.before = (_call, count) => {
      if (count > 40) {
        throw failure;
      }
    };
    const error = await errorOf(start());
    expect(error).toMatchObject({ code: 'import_stopped', cause: failure });
    expect(String(error)).toContain('The checkpoints are kept');
    expect(to.calls.length).toBeLessThanOrEqual(43);
    expect(store.records.size).toBe(40);
  });

  it('stops at a token that Notion refuses', async () => {
    const source = createNotionClient({
      token: 'synthetic',
      fetchImpl: async () => new Response('{"code":"unauthorized"}', { status: 401 }),
    });
    const { to, start } = setUp();
    expect(await errorOf(start({ source }))).toMatchObject({ code: 'import_stopped' });
    expect(to.calls).toEqual([]);
  });

  it('stops when a checkpoint cannot be saved', async () => {
    const { to, store, start } = setUp();
    const save = async (): Promise<void> => {
      throw new Error('disk full');
    };
    const checkpoints = { load: store.load, save };
    expect(await errorOf(start({ checkpoints }))).toMatchObject({ code: 'checkpoint_failed' });
    expect(to.calls.length).toBeLessThanOrEqual(3);
  });

  it('runs at most 3 reads and 3 writes at once and holds the contents of 3 pages', async () => {
    const { workspace, from, to, start } = setUp();
    const pages = new Set(workspace.objects.map(({ id }) => id));
    const open = new Set<string>();
    let isReading = false;
    let highestOpen = 0;
    const { listBlockChildren } = from.source;
    to.hooks.after = (call) => {
      open.delete(call.replace('writePageDocument page-', ''));
    };
    await start({
      source: {
        ...from.source,
        listBlockChildren: (id) => {
          if (isReading && pages.has(id) && id !== UNREADABLE) {
            open.add(compact(id));
            highestOpen = Math.max(highestOpen, open.size);
          }
          return listBlockChildren(id);
        },
      },
      onProgress: ({ pass }) => {
        isReading = pass > 1;
      },
    });
    expect(from.gauge.highest).toBe(3);
    expect(to.gauge.highest).toBe(3);
    expect(highestOpen).toBe(3);
  });

  it('gives counts for each pass, also for what an earlier run completed', async () => {
    const { from, to, start } = setUp();
    const last = async (): Promise<ImportProgress[]> => {
      const counts = new Map<number, ImportProgress>();
      await start({ onProgress: (progress) => counts.set(progress.pass, progress) });
      return [...counts.values()];
    };
    const expected = [
      { pass: 1, total: 82, completed: 82, failed: 0 },
      { pass: 2, total: 80, completed: 79, failed: 1 },
      { pass: 3, total: 34, completed: 34, failed: 0 },
    ];
    expect(await last()).toEqual(expected);
    const calls = to.calls.length;
    from.requests.length = 0;
    expect(await last()).toEqual(expected);
    expect(to.calls).toHaveLength(calls);
    expect(from.requests).toEqual([UNREADABLE]);
  });

  it('handles rows without a database, cycles, synced copies and objects without an ID', async () => {
    const workspace = createWorkspace();
    const { objects, rows, children } = workspace;
    const orphan = row(60);
    const nested = database(2);
    const looped = row(61);
    const properties = { 'My title': { type: 'title', title: [text('Special')] } };
    const common = { object: 'page', properties, last_edited_time: EDITED };
    const inNested = { ...common, id: looped, parent: below('database_id', nested) };
    objects.push(
      { ...common, id: orphan, parent: below('database_id', uuid('d', 1)) },
      { ...common, object: 'database', id: nested, title: [], parent: below('page_id', looped) },
      inNested,
      { object: 'page' },
    );
    rows.set(nested, [inNested, { ...common }]);
    children.set(orphan, []);
    children.set(looped, []);
    // Page 0 is read first and shows the block of page 2 that contains page 22.
    const copy = blockId(page(0), 8);
    const original = blockId(page(2), 1);
    const source = { synced_from: { type: 'block_id', block_id: original } };
    children.get(page(0))?.push(block(copy, 'synced_block', source, true));
    children.set(copy, [block(original, 'toggle', { rich_text: [] }, true)]);

    const { to, start } = setUp(workspace);
    const result = await start();
    // 82, the row without a database, the database, its row, its row without an ID, and nothing.
    expect(result.report).toMatchObject({ pagesTotal: 87, pagesImported: 84 });
    expect(to.repeated()).toBe(0);
    expect(to.objects.has(`row-${compact(looped)}`)).toBe(false);
    expect(to.objects.get(`page-${compact(page(22))}`)?.get('parentId')).toBe(
      `page-${compact(page(2))}`,
    );
    expect(issuesOf(result, orphan)).toContainEqual(
      expect.objectContaining({ kind: 'left_out', reason: 'values_without_database' }),
    );
    expect(issuesOf(result, looped)).toContainEqual(expect.objectContaining({ reason: 'cycle' }));
    expect(result.issues.filter(({ id }) => id === null).map(({ step }) => step)).toEqual([
      'inventory',
      'rows',
    ]);
    expect(await start()).toEqual(result);
  });

  it('writes edited pages and rows again without creating them', async () => {
    const { workspace, to, start } = setUp();
    await start();
    const calls = to.calls.length;
    const later = '2026-01-05T00:00:00.000Z';
    const pageIndex = workspace.objects.findIndex(({ id }) => id === page(3));
    workspace.objects[pageIndex] = { ...workspace.objects[pageIndex], last_edited_time: later };
    workspace.children.set(page(3), [paragraph(blockId(page(3), 0), 'edited')]);
    const rows = workspace.rows.get(database(0)) ?? [];
    const title = { type: 'title', title: [text('Row 0')] };
    const url = { type: 'url', url: null };
    rows[0] = {
      ...rows[0],
      properties: {
        'My title': title,
        'My rich_text': { type: 'rich_text', rich_text: [] },
        'My url': url,
      },
    };
    await start();

    const key = compact(row(0));
    expect(to.calls.slice(calls).sort()).toEqual([
      `updateRow row-${key}`,
      `writePageDocument page-${compact(page(3))}`,
    ]);
    expect(to.objects.get(`row-${key}`)?.has('value My rich_text')).toBe(false);
    expect(to.objects.get(`row-${key}`)?.has('value My url')).toBe(false);
    expect(JSON.stringify(to.objects.get(`page-${compact(page(3))}`)?.get('document'))).toContain(
      'edited',
    );
  });

  it('gives icons and covers to the target and reports each one that is lost', async () => {
    const { to, start } = setUp();
    const result = await start();
    const lookOf = (id: string): unknown[] =>
      ['icon', 'cover'].map((name) => to.objects.get(id)?.get(name));
    const lost = (id: string, step: string, reasons: readonly string[]): object[] =>
      reasons.map((reason) => ({ id, step, kind: 'left_out', part: null, reason }));

    expect(lookOf(`page-${compact(page(10))}`)).toEqual(['🚀', COVER]);
    expect(lookOf(`database-${compact(database(0))}`)).toEqual(['🚀', COVER]);
    expect(lookOf(`page-${compact(page(11))}`)).toEqual([null, null]);
    expect(lookOf(`page-${compact(page(12))}`)).toEqual([null, null]);
    expect(issuesOf(result, page(10))).toEqual([]);
    expect(issuesOf(result, page(11))).toEqual(
      lost(page(11), 'create', [ICON_IMAGE, HOSTED_COVER]),
    );
    for (const id of [row(7), row(49)]) {
      expect(issuesOf(result, id).filter(({ part }) => part === null)).toEqual(
        lost(id, 'rows', [NO_ROW_ICON, NO_ROW_COVER]),
      );
    }
    expect(result.report.unsupported).toEqual(
      expect.arrayContaining([ICON_IMAGE, HOSTED_COVER, NO_ROW_ICON, NO_ROW_COVER]),
    );
    expect(await start()).toEqual(result);
  });

  it('updates a page or database when its icon or cover changes, and only then', async () => {
    const { workspace, to, start } = setUp();
    const change = (id: string, look: object): void => {
      const index = workspace.objects.findIndex((object) => object.id === id);
      workspace.objects[index] = { ...workspace.objects[index], ...look };
    };
    const creationsOf = async (): Promise<string[]> => {
      const before = to.calls.length;
      await start();
      return to.calls.slice(before).filter((call) => /^(create|add)/.test(call));
    };
    await start();
    const count = to.objects.size;
    const lookOfTen = (): unknown[] => {
      const written = to.objects.get(`page-${compact(page(10))}`);
      return [written?.get('icon'), written?.get('cover')];
    };
    const createPageTen = [`createPage ${compact(page(10))}`];

    change(page(10), { icon: { type: 'emoji', emoji: '🌙' } });
    expect(await creationsOf()).toEqual(createPageTen);
    expect(lookOfTen()).toEqual(['🌙', COVER]);

    change(page(10), { cover: null });
    expect(await creationsOf()).toEqual(createPageTen);
    expect(lookOfTen()).toEqual(['🌙', null]);

    change(database(0), { icon: null });
    expect(await creationsOf()).toEqual([`createDatabase ${compact(database(0))}`]);

    // Only the address of a file that is not kept is new.
    change(page(11), { cover: hostedFile(2) });
    expect(await creationsOf()).toEqual([]);
    expect(to.objects.size).toBe(count);
  });

  it('works with a target that does not know icons and covers', async () => {
    const { to, start } = setUp();
    const target: ImportTarget = {
      ...to.target,
      createPage: ({
        key,
        parentId,
        title,
      }: {
        key: string;
        parentId: string | null;
        title: string;
      }) => to.target.createPage({ key, parentId, title }),
    };
    expect((await start({ target })).report.pagesImported).toBe(81);
    expect(to.objects.get(`page-${compact(page(10))}`)?.has('icon')).toBe(false);
  });

  it('keeps long titles of many parts in full', async () => {
    const parts = Array.from({ length: 60 }, (_, index) => `Part ${index} of a title 📚 `);
    const workspace = createWorkspace();
    const [first, second] = [page(10), database(0)].map((id) =>
      workspace.objects.findIndex((object) => object.id === id),
    );
    const title = parts.map((part) => text(part));
    const properties = { title: { id: 'title', type: 'title', title } };
    workspace.objects[first ?? 0] = { ...workspace.objects[first ?? 0], properties };
    workspace.objects[second ?? 0] = { ...workspace.objects[second ?? 0], title };
    const { to, start } = setUp(workspace);
    await start();
    for (const id of [`page-${compact(page(10))}`, `database-${compact(database(0))}`]) {
      expect(to.objects.get(id)?.get('title')).toBe(parts.join(''));
    }
  });

  it('keeps the emoji of a callout and reports an image as its icon once', async () => {
    const workspace = createWorkspace();
    const callout = (index: number, icon: object): NotionBlock =>
      block(blockId(page(12), index), 'callout', { rich_text: [text('Note')], icon });
    workspace.children.set(page(12), [
      callout(0, { type: 'emoji', emoji: '🔥' }),
      callout(1, IMAGE),
      callout(2, hostedFile(1)),
    ]);
    const { to, start } = setUp(workspace);
    const result = await start();
    const written = to.objects.get(`page-${compact(page(12))}`)?.get('document');
    expect(written).toMatchObject({
      content: ['🔥', '', ''].map((icon) => ({ type: 'callout', attrs: { icon } })),
    });
    expect(issuesOf(result, page(12))).toEqual(
      [1, 2].map((index) => ({
        id: page(12),
        step: 'contents',
        kind: 'simplified',
        part: blockId(page(12), index),
        reason: 'icon',
      })),
    );
  });
});

function isResult(value: unknown): boolean {
  return typeof value === 'object' && value !== null && 'report' in value;
}
