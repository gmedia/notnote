import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import test from 'node:test';
import { createS3Storage, readS3Settings } from '../dist/index.js';

/*
 * The client against a real storage, for example the one of `infra/docker`. It is not part of CI:
 * the other tests use a small server that checks every signature and needs no container.
 */

const settings = readS3Settings(process.env);
if (settings === undefined) throw new Error('Set the S3_ variables of .env.example');

const storage = createS3Storage(settings);

async function* inParts(body: Buffer): AsyncGenerator<Buffer> {
  for (let at = 0; at < body.length; at += 50_000) yield body.subarray(at, at + 50_000);
}

async function read(key: string, range?: { start: number; end: number }): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of await storage.get(key, range)) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks);
}

for (const size of [0, 1, 65_536, 65_537, 20_971_520])
  test(`stores, reads and deletes ${size} bytes`, { timeout: 60_000 }, async () => {
    const key = `test/${randomUUID()}`;
    const body = randomBytes(size);
    await storage.put(key, inParts(body), size);
    assert.ok((await read(key)).equals(body));
    if (size > 10)
      assert.ok((await read(key, { start: 5, end: 9 })).equals(body.subarray(5, 10)), 'range');

    await assert.rejects(storage.put(key, inParts(body), size + 1), 'a body that ends too early');
    assert.ok((await read(key)).equals(body), 'and changes nothing');

    await storage.delete(key);
    await storage.delete(key);
    await assert.rejects(storage.get(key), /status 404/);
  });

test('refuses a wrong secret', { timeout: 60_000 }, async () => {
  const wrong = createS3Storage({ ...settings, secretAccessKey: 'wrong' });
  await assert.rejects(wrong.get('test/none'), /status 403/);
  await assert.rejects(wrong.put('test/none', inParts(Buffer.alloc(10)), 10), /status 403/);
});
