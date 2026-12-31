import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { buffer } from 'node:stream/consumers';
import { setTimeout as delay } from 'node:timers/promises';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createS3Storage, objectUrl, readS3Settings, signedLength } from '../src/s3-storage';
import { startFakeS3, type FakeS3 } from './fake-s3';

const ENV = {
  S3_ENDPOINT: 'http://127.0.0.1:8333',
  S3_REGION: 'eu-central-1',
  S3_BUCKET: 'files',
  S3_ACCESS_KEY_ID: 'id',
  S3_SECRET_ACCESS_KEY: 'very secret',
  S3_FORCE_PATH_STYLE: 'true',
};

let fake: FakeS3;
beforeEach(async () => {
  fake = await startFakeS3();
});
afterEach(() => fake.close());

async function* inParts(body: Buffer, size: number): AsyncGenerator<Buffer> {
  for (let at = 0; at < body.length; at += size) yield body.subarray(at, at + size);
}

describe('S3 settings', () => {
  it('are optional, but only all together', () => {
    expect(readS3Settings({})).toBeUndefined();
    expect(readS3Settings({ S3_ENDPOINT: ' ', S3_REGION: 'x' })).toBeUndefined();
    expect(readS3Settings(ENV)).toMatchObject({
      bucket: 'files',
      region: 'eu-central-1',
      forcePathStyle: true,
    });
    expect(readS3Settings({ ...ENV, S3_REGION: '', S3_FORCE_PATH_STYLE: '' })).toMatchObject({
      region: 'us-east-1',
      forcePathStyle: false,
    });
    expect(() => readS3Settings({ ...ENV, S3_BUCKET: '', S3_ACCESS_KEY_ID: undefined })).toThrow(
      'File storage also needs S3_BUCKET, S3_ACCESS_KEY_ID',
    );
  });

  it.each([
    ['S3_ENDPOINT', 'storage:8333'],
    ['S3_ENDPOINT', 'ftp://storage'],
    ['S3_ENDPOINT', 'http://storage/path'],
    ['S3_ENDPOINT', 'http://user:very%20secret@storage'],
    ['S3_BUCKET', '../other'],
    ['S3_FORCE_PATH_STYLE', 'yes'],
  ])('refuse %s=%s without repeating a secret', (name, value) => {
    const read = (): unknown => readS3Settings({ ...ENV, [name]: value });
    expect(read).toThrow(name);
    expect(read).not.toThrow(/secret/);
  });
});

describe('S3 storage', () => {
  it.each([0, 1, 65_535, 65_536, 65_537, 200_000])(
    'stores, reads and deletes %i bytes',
    async (size) => {
      const storage = createS3Storage(fake.settings);
      const body = randomBytes(size);
      await storage.put('a/b', inParts(body, 7_001), size);
      expect(fake.objects.get('a/b')?.equals(body)).toBe(true);
      expect((await buffer(await storage.get('a/b'))).equals(body)).toBe(true);
      await storage.delete('a/b');
      await storage.delete('a/b');
      expect(fake.objects.size).toBe(0);
    },
  );

  it('knows the length of the signed body, as in the example of AWS', () => {
    expect(signedLength(66_560)).toBe(66_824);
  });

  it('reads a part', async () => {
    const storage = createS3Storage(fake.settings);
    fake.objects.set('a', Buffer.from('0123456789'));
    expect(String(await buffer(await storage.get('a', { start: 2, end: 4 })))).toBe('234');
  });

  it.each([
    ['shorter', 9],
    ['longer', 11],
  ])('stores nothing when the body is %s than announced', async (_name, size) => {
    const storage = createS3Storage(fake.settings);
    await expect(storage.put('a', inParts(Buffer.alloc(size), 3), 10)).rejects.toThrow('size');
    await delay(50);
    expect(fake.objects.size).toBe(0);
  });

  it('is refused with a wrong key, and says only the status', async () => {
    const storage = createS3Storage({ ...fake.settings, secretAccessKey: 'wrong' });
    await expect(storage.get('a')).rejects.toThrow('The file storage answered GET with status 403');
    await expect(storage.put('a', inParts(Buffer.alloc(9_000_000), 65_536), 9_000_000))
      .rejects //
      .toThrow('The file storage answered PUT with status 403');
  });

  it.each([
    [true, 'http://storage:8333/files/a/b'],
    [false, 'http://files.storage:8333/a/b'],
  ])('puts the bucket into the path: %s', (forcePathStyle, address) => {
    const endpoint = new URL('http://storage:8333');
    expect(objectUrl({ endpoint, bucket: 'files', forcePathStyle }, 'a/b').href).toBe(address);
  });

  it('does not read ahead of a storage that is slow', async () => {
    // It takes the connection and never reads.
    const server = createServer((request) => void request.pause()).listen(0, '127.0.0.1');
    await once(server, 'listening');
    const { port } = server.address() as { port: number };
    const storage = createS3Storage({
      ...fake.settings,
      endpoint: new URL(`http://127.0.0.1:${port}`),
    });
    const size = 200 * 65_536;
    let taken = 0;
    async function* body(): AsyncGenerator<Buffer> {
      for (; taken < size; taken += 65_536) yield Buffer.alloc(65_536);
    }
    const controller = new AbortController();
    const upload = storage.put('a', body(), size, controller.signal);
    const ended = expect(upload).rejects.toThrow('aborted');
    await delay(500);
    // What fits into the buffers of the two sockets, and not the whole file.
    expect(taken).toBeLessThan(size * 0.8);
    controller.abort();
    await ended;
    server.closeAllConnections();
    server.close();
  });
});
