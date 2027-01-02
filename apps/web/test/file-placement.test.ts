import * as Y from 'yjs';
import { describe, expect, it } from 'vitest';
import { ApiClientError } from '../src/api.js';
import type { FileClient } from '../src/file-client.js';
import { placeInStoredPage } from '../src/file-placement.js';
import { FileUploads } from '../src/file-uploads.js';
import { encodeBase64 } from '../src/page-content-sync.js';
import type { PageUpdatesClient } from '../src/page-content-sync.js';
import { doc, other, p, toggle } from './editor/documents.js';
import { pageOf, xmlOf } from './editor/yjs-pages.js';

const FILE = { id: 'f', pageId: 'p', name: 'a.pdf', type: 'application/octet-stream', size: 7 };
const PLACEMENT = { uploadId: 'u', file: FILE, claim: () => true };

function storedPage(page: Y.Doc) {
  const log = [encodeBase64(Y.encodeStateAsUpdate(page))];
  const client: PageUpdatesClient = {
    replay: async () => ({
      updates: log.map((update, index) => ({ seq: String(index + 1), update, createdAt: '' })),
      nextAfterSeq: String(log.length),
      hasMore: false,
    }),
    append: async (update) => {
      log.push(update);
      return { seq: String(log.length), createdAt: '' };
    },
  };
  const read = (): Y.Doc => {
    const result = new Y.Doc();
    for (const update of log) Y.applyUpdate(result, Buffer.from(update, 'base64'));
    return result;
  };
  return { client, log, read };
}

describe('placeInStoredPage', () => {
  it('writes the file into each block that waits for it, and nothing else', async () => {
    const page = pageOf(
      doc(
        p('text'),
        other('file', { name: 'mine', uploadId: 'u' })(),
        toggle(p('in here'), other('image', { name: 'mine', alt: 'x', uploadId: 'u' })()),
        other('file', { name: 'b', uploadId: 'v' })(),
      ),
    );
    const { client, log, read } = storedPage(page);
    expect(await placeInStoredPage(client, PLACEMENT)).toBe(true);
    expect(log).toHaveLength(2);
    // Only the change is sent, not the page.
    expect(Buffer.from(log[1] ?? '', 'base64').includes('in here')).toBe(false);
    const after = read();
    const [, file, box, untouched] = after.getXmlFragment('content').toArray() as Y.XmlElement[];
    const stored = { fileId: 'f', pageId: 'p', name: 'a.pdf' };
    expect(file?.getAttributes()).toEqual({ ...stored, size: 7 });
    expect((box?.get(1) as Y.XmlElement).getAttributes()).toEqual({ ...stored, alt: 'x' });
    expect(untouched?.getAttributes()).toEqual({ name: 'b', uploadId: 'v' });
    expect(after.getMap('schema').toJSON()).toEqual({ '4': true });
  });

  it('changes nothing without such a block, and in a page of a newer version', async () => {
    const { client, log } = storedPage(pageOf(doc(p('a'))));
    expect(await placeInStoredPage(client, PLACEMENT)).toBe(false);
    const newer = pageOf(doc(other('kanban')(), other('file', { uploadId: 'u' })()));
    const before = xmlOf(newer);
    const page = storedPage(newer);
    await expect(placeInStoredPage(page.client, PLACEMENT)).rejects.toMatchObject({
      code: 'newer_page',
    });
    expect(xmlOf(page.read())).toBe(before);
    expect([log.length, page.log.length]).toEqual([1, 1]);
  });

  it('counts a block that has the file already, also in a page of a newer version', async () => {
    const shown = other('file', { name: 'a.pdf', fileId: 'f', pageId: 'p' })();
    for (const page of [doc(shown), doc(other('kanban')(), shown)]) {
      const { client, log } = storedPage(pageOf(page));
      expect(await placeInStoredPage(client, PLACEMENT)).toBe(true);
      expect(log).toHaveLength(1);
    }
  });

  it('sends nothing when the upload was cancelled meanwhile', async () => {
    const { client, log } = storedPage(pageOf(doc(other('file', { uploadId: 'u' })())));
    expect(await placeInStoredPage(client, { ...PLACEMENT, claim: () => false })).toBe(false);
    expect(log).toHaveLength(1);
  });
});

describe('an upload whose change of a closed page gets no answer', () => {
  const TARGET = { workspaceId: 'w', pageId: 'p', subject: 's' };

  /** `isStored` tells if the change arrived before the connection broke. */
  async function loseAnswer(isStored: boolean) {
    const page = storedPage(pageOf(doc(p('text'), other('file', { name: 'a', uploadId: 'u' })())));
    let isBroken = true;
    const append: PageUpdatesClient['append'] = async (update) => {
      const answer = isStored || !isBroken ? await page.client.append(update) : null;
      if (isBroken || answer === null) throw new ApiClientError('x', 0, 'network_error');
      return answer;
    };
    const removed: string[] = [];
    const unused = () => Promise.reject(new Error('not used'));
    const client: FileClient = {
      settings: unused,
      details: unused,
      download: unused,
      upload: async () => FILE,
      remove: async (_pageId, fileId) => void removed.push(fileId),
    };
    const uploads = new FileUploads({
      guard: { setHeld: () => undefined },
      placeInClosedPage: ({ id }, file, claim) =>
        placeInStoredPage({ ...page.client, append }, { uploadId: id, file, claim }),
    });
    const source = { kind: 'file', file: new Blob(['x']), preview: null } as const;
    uploads.add({ id: 'u', target: TARGET, name: 'a', client, source });
    await settle();
    expect(uploads.getFailed()).toMatchObject([{ id: 'u', canRetry: true, mayBeInPage: true }]);
    const fileIds = () =>
      [...xmlOf(page.read()).matchAll(/fileId="([^"]*)"/g)].map(([, fileId]) => fileId);
    return { uploads, removed, fileIds, repair: () => (isBroken = false) };
  }
  const settle = () => new Promise((resolve) => setTimeout(resolve, 10));

  it.each([true, false])('is placed by "Try again" (arrived before: %s)', async (isStored) => {
    const { uploads, removed, fileIds, repair } = await loseAnswer(isStored);
    repair();
    uploads.retry('u');
    await settle();
    expect([uploads.get('u'), uploads.getFailed(), removed]).toEqual([undefined, [], []]);
    expect(fileIds()).toEqual(['f']);
  });

  it('keeps its file after "Discard"', async () => {
    const { uploads, removed, fileIds } = await loseAnswer(true);
    uploads.cancel('u');
    await settle();
    expect([uploads.getFailed(), removed, fileIds()]).toEqual([[], [], ['f']]);
  });

  it('is done when the page is opened and shows the file', async () => {
    const { uploads, removed } = await loseAnswer(true);
    const close = uploads.openPage(TARGET, (_id, file) => file.id === 'f');
    expect(uploads.get('u')).toBeUndefined();
    close();
    expect([uploads.getFailed(), removed]).toEqual([[], []]);
  });

  it('keeps its file when the opened page does not show it yet, also after leaving', async () => {
    const { uploads, removed } = await loseAnswer(true);
    const close = uploads.openPage(TARGET, () => false);
    uploads.retry('u');
    await settle();
    expect(uploads.get('u')?.status).toBe('unplaced');
    close();
    await settle();
    expect(removed).toEqual([]);
  });

  it('keeps its file when it is cancelled in the page while the change is on its way', async () => {
    const page = storedPage(pageOf(doc(other('file', { uploadId: 'u' })())));
    const removed: string[] = [];
    let arrive: () => void = () => undefined;
    const unused = () => Promise.reject(new Error('not used'));
    const uploads = new FileUploads({
      guard: { setHeld: () => undefined },
      placeInClosedPage: ({ id }, file, claim) =>
        placeInStoredPage(
          {
            ...page.client,
            append: async (update) => {
              await new Promise<void>((resolve) => (arrive = resolve));
              return page.client.append(update);
            },
          },
          { uploadId: id, file, claim },
        ),
    });
    uploads.add({
      id: 'u',
      target: TARGET,
      name: 'a',
      source: { kind: 'file', file: new Blob(['x']), preview: null },
      client: {
        settings: unused,
        details: unused,
        download: unused,
        upload: async () => FILE,
        remove: async (_pageId, fileId) => void removed.push(fileId),
      },
    });
    await settle();
    uploads.cancel('u');
    arrive();
    await settle();
    expect([removed, page.log.length]).toEqual([[], 2]);
  });
});
