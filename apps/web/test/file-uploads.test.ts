import { describe, expect, it, vi } from 'vitest';
import { ApiClientError } from '../src/api.js';
import type { FileClient, StoredFile, UploadOptions } from '../src/file-client.js';
import { describeFileError, formatFileSize } from '../src/file-client.js';
import { FileUploads, createUploadId } from '../src/file-uploads.js';
import type { FileUploadsOptions, PlaceInClosedPage, UploadSource } from '../src/file-uploads.js';

const TARGET = { workspaceId: 'w', pageId: 'p', subject: 's' };
const OTHER = { ...TARGET, pageId: 'q' };
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
const stored = (name: string, pageId = 'p'): StoredFile => ({
  id: `file of ${name}`,
  pageId,
  name,
  type: 'application/octet-stream',
  size: 1,
});

interface Running extends UploadOptions {
  readonly file: Blob;
  finish(): void;
  fail(error: unknown): void;
}

function setup(options: FileUploadsOptions = {}) {
  const running = new Map<string, Running>();
  const removed: string[] = [];
  const guard = { setHeld: vi.fn<(holder: object, held: boolean) => void>() };
  const client: FileClient = {
    settings: () => Promise.reject(new Error('not used')),
    details: () => Promise.reject(new Error('not used')),
    upload: (pageId, file, name, upload) =>
      new Promise((resolve, reject) => {
        upload.signal.addEventListener('abort', () => reject(new Error('aborted')));
        running.set(name, {
          ...upload,
          file,
          finish: () => resolve(stored(name, pageId)),
          fail: reject,
        });
      }),
    download: async (pageId, fileId) => new Blob([`${pageId}/${fileId}`]),
    remove: async (_pageId, fileId) => void removed.push(fileId),
  };
  const uploads = new FileUploads({ guard, ...options });
  const add = (name: string, target = TARGET, source?: UploadSource): void =>
    uploads.add({
      id: name,
      target,
      name,
      client,
      source: source ?? { kind: 'file', file: new Blob([name]), preview: null },
    });
  const run = (name: string): Running => {
    const upload = running.get(name);
    if (upload === undefined) throw new Error(`${name} does not run`);
    return upload;
  };
  const isHeld = (): boolean | undefined => guard.setHeld.mock.lastCall?.[1];
  return { uploads, add, run, running, removed, isHeld };
}

describe('FileUploads', () => {
  it('puts a finished file into its block, and guards the tab until then', async () => {
    const { uploads, add, run, isHeld } = setup();
    const place = vi.fn(() => true);
    uploads.openPage(TARGET, place);
    expect(isHeld()).toBe(false);
    add('a');
    expect([uploads.get('a')?.status, isHeld()]).toEqual(['sending', true]);
    run('a').onProgress(0.5);
    expect(uploads.get('a')?.progress).toBe(0.5);
    run('a').finish();
    await settle();
    expect(place).toHaveBeenCalledExactlyOnceWith('a', stored('a'));
    expect([uploads.get('a'), isHeld()]).toEqual([undefined, false]);
  });

  it('sends three at a time, in order', async () => {
    const { uploads, add, run, running } = setup();
    uploads.openPage(TARGET, () => true);
    for (const name of ['a', 'b', 'c', 'd', 'e']) add(name);
    expect([...running.keys()]).toEqual(['a', 'b', 'c']);
    expect(uploads.get('d')?.status).toBe('waiting');
    run('b').finish();
    await settle();
    expect([...running.keys()]).toEqual(['a', 'b', 'c', 'd']);
    run('a').fail(new Error('x'));
    await settle();
    expect(uploads.get('e')?.status).toBe('sending');
  });

  it('keeps a failed file, tells why, and sends it again', async () => {
    const { uploads, add, run, isHeld } = setup();
    const place = vi.fn(() => true);
    uploads.openPage(TARGET, place);
    add('a');
    run('a').fail(new ApiClientError('x', 503, 'storage_unavailable'));
    await settle();
    expect(uploads.get('a')).toMatchObject({ status: 'failed', canRetry: true });
    expect(isHeld()).toBe(true);
    expect(uploads.getFailed()).toEqual([]);
    uploads.retry('a');
    expect(await run('a').file.text()).toBe('a');
    run('a').finish();
    await settle();
    expect(place).toHaveBeenCalledOnce();
  });

  it('cancels, and removes a file that was stored in the same moment', async () => {
    const { uploads, add, run, removed, isHeld } = setup();
    uploads.openPage(TARGET, () => true);
    add('a');
    run('a').finish();
    uploads.cancel('a');
    await settle();
    expect(removed).toEqual(['file of a']);
    expect([uploads.get('a'), isHeld()]).toEqual([undefined, false]);
    add('b');
    uploads.cancel('b');
    expect(run('b').signal.aborted).toBe(true);
  });

  it('waits for a block that is gone, also after the page is closed, and keeps the file', async () => {
    const { uploads, add, run, removed, isHeld } = setup();
    const blocks = new Set<string>();
    const close = uploads.openPage(TARGET, (id) => blocks.has(id));
    add('a');
    add('b');
    for (const name of ['a', 'b']) run(name).finish();
    await settle();
    expect([uploads.get('a')?.status, isHeld()]).toEqual(['unplaced', false]);
    blocks.add('a');
    uploads.placeWaiting(TARGET);
    expect(uploads.get('a')).toBeUndefined();
    expect(removed).toEqual([]);
    close();
    expect([removed, isHeld()]).toEqual([[], false]);
    // Another tab has brought the block back.
    blocks.add('b');
    uploads.openPage(TARGET, (id) => blocks.has(id));
    expect([uploads.get('b'), removed]).toEqual([undefined, []]);
  });

  it('goes on after the page is closed, and writes into the stored page', async () => {
    const placeInClosedPage = vi.fn(async () => true);
    const { uploads, add, run, isHeld } = setup({ placeInClosedPage });
    uploads.openPage(TARGET, () => true)();
    add('a');
    uploads.openPage(OTHER, () => true);
    run('a').finish();
    await settle();
    expect(placeInClosedPage).toHaveBeenCalledOnce();
    expect([uploads.get('a'), isHeld()]).toEqual([undefined, false]);
  });

  it('reports a failure of a page that is not open, and only there', async () => {
    let isDown = true;
    const placeInClosedPage = async (): Promise<boolean> => {
      if (isDown) throw new ApiClientError('x', 0, 'network_error');
      return true;
    };
    const { uploads, add, run, isHeld } = setup({ placeInClosedPage });
    add('a');
    run('a').finish();
    await settle();
    expect(uploads.getFailed()).toMatchObject([{ id: 'a', canRetry: true }]);
    expect(isHeld()).toBe(true);
    const close = uploads.openPage(TARGET, () => false);
    expect(uploads.getFailed()).toEqual([]);
    close();
    isDown = false;
    // The bytes are stored already, so only the last step is repeated.
    uploads.retry('a');
    await settle();
    expect([uploads.getFailed(), uploads.get('a')]).toEqual([[], undefined]);
  });

  it('keeps a file whose block is gone from the closed page, and waits for the block', async () => {
    const { uploads, add, run, removed, isHeld } = setup({ placeInClosedPage: async () => false });
    add('a');
    run('a').finish();
    await settle();
    expect([removed, uploads.getFailed(), isHeld()]).toEqual([[], [], false]);
    const place = vi.fn(() => true);
    uploads.openPage(TARGET, place);
    expect(place).toHaveBeenCalledExactlyOnceWith('a', stored('a'));
    expect([uploads.get('a'), removed]).toEqual([undefined, []]);
  });

  it('does not change a page after its upload was cancelled', async () => {
    let reachPage: () => void = () => undefined;
    const claims: boolean[] = [];
    const placeInClosedPage: PlaceInClosedPage = async (_upload, _file, claim) => {
      await new Promise<void>((resolve) => (reachPage = resolve));
      claims.push(claim());
      return claims[0] === true;
    };
    const { uploads, add, run, removed } = setup({ placeInClosedPage });
    add('a');
    run('a').finish();
    await settle();
    uploads.cancel('a');
    expect(removed).toEqual(['file of a']);
    reachPage();
    await settle();
    expect(claims).toEqual([false]);
  });

  it('copies a file with the access of the user', async () => {
    const { uploads, add, run } = setup();
    uploads.openPage(TARGET, () => true);
    add('a', TARGET, { kind: 'copy', pageId: 'q', fileId: 'f' });
    await settle();
    expect(await run('a').file.text()).toBe('q/f');
  });
});

describe('texts about files', () => {
  it.each([
    [0, '0 bytes'],
    [1_023, '1023 bytes'],
    [1_536, '1.5 KB'],
    [20_971_520, '20 MB'],
    [3 * 1_024 ** 4, '3072 GB'],
  ])('%i bytes are %s', (bytes, text) => {
    expect(formatFileSize(bytes)).toBe(text);
  });

  it('say when another try makes no sense', () => {
    const canRetry = (code: string | null) =>
      describeFileError(new ApiClientError('x', 400, code)).canRetry;
    for (const code of ['file_too_large', 'storage_not_configured', 'forbidden', 'page_not_found'])
      expect(canRetry(code), code).toBe(false);
    for (const code of ['network_error', 'storage_unavailable', null])
      expect(canRetry(code), String(code)).toBe(true);
  });
});

it('makes IDs without the functions that need HTTPS', () => {
  const ids = new Set(Array.from({ length: 100 }, createUploadId));
  expect(ids.size).toBe(100);
  for (const id of ids) expect(id).toMatch(/^[0-9a-f]{32}$/);
});
