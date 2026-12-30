// @vitest-environment jsdom
import { createServer } from 'node:http';
import type { IncomingMessage, Server } from 'node:http';
import { once } from 'node:events';
import { afterEach, describe, expect, it } from 'vitest';
import { createFileClient } from '../src/file-client.js';

const SUBJECT = 'alice';
const servers: Server[] = [];
afterEach(() => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    server.close();
  }
});

interface Seen {
  readonly method: string | undefined;
  readonly url: string | undefined;
  readonly authorization: string | undefined;
  readonly body: string;
}

async function readBody(request: IncomingMessage): Promise<string> {
  let body = '';
  for await (const chunk of request) body += String(chunk);
  return body;
}

/** The requests go through a real connection, because the progress of an upload depends on it. */
async function start(status: number, body: string) {
  const seen: Seen[] = [];
  const server = createServer((request, response) => {
    response.setHeader('access-control-allow-origin', '*');
    response.setHeader('access-control-allow-headers', 'authorization, content-type');
    response.setHeader('access-control-allow-methods', 'GET, POST, DELETE');
    if (request.method === 'OPTIONS') {
      response.end();
      return;
    }
    void readBody(request).then((received) => {
      const { method, url, headers } = request;
      seen.push({ method, url, authorization: headers.authorization, body: received });
      response.writeHead(status).end(body);
    });
  }).listen(0, '127.0.0.1');
  servers.push(server);
  await once(server, 'listening');
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('No port');
  const baseUrl = `http://127.0.0.1:${address.port}`;
  return { seen, client: createFileClient({ baseUrl, workspaceId: 'w', subject: SUBJECT }) };
}

const upload = (signal = new AbortController().signal, onProgress = (_part: number) => {}) => ({
  signal,
  onProgress,
});

describe('file client', () => {
  it('sends a file with its name, and the token only in a header', async () => {
    const answer = { id: 'f', pageId: 'p', name: 'x', type: 'image/png', size: 3, sha256: 'y' };
    const { seen, client } = await start(201, JSON.stringify(answer));
    const parts: number[] = [];
    const file = new Blob(['abc']);
    const result = await client.upload(
      'p',
      file,
      'ä & b.png',
      upload(undefined, (part) => parts.push(part)),
    );
    expect(result).toEqual({ id: 'f', pageId: 'p', name: 'x', type: 'image/png', size: 3 });
    expect(seen).toEqual([
      {
        method: 'POST',
        url: '/v1/workspaces/w/pages/p/files?name=%C3%A4%20%26%20b.png',
        authorization: `Bearer stub:${SUBJECT}`,
        body: 'abc',
      },
    ]);
    expect(parts.at(-1)).toBe(1);
  });

  it('reads what the server knows about a file', async () => {
    const answer = { id: 'f', pageId: 'p', name: 'x', type: 'image/png', size: 3 };
    const { seen, client } = await start(200, JSON.stringify({ ...answer, sha256: 'y' }));
    expect(await client.details('p', 'f')).toEqual(answer);
    expect(seen.map(({ method, url }) => `${method} ${url}`)).toEqual([
      'GET /v1/workspaces/w/pages/p/files/f/details',
    ]);
  });

  it('gives the code of the API, also for an upload', async () => {
    const { client } = await start(
      413,
      '{"error":{"code":"file_too_large","message":"Too large"}}',
    );
    const failure = { status: 413, code: 'file_too_large' };
    await expect(client.upload('p', new Blob(['a']), 'a', upload())).rejects.toMatchObject(failure);
    await expect(client.download('p', 'f')).rejects.toMatchObject(failure);
    await expect(client.remove('p', 'f')).rejects.toMatchObject(failure);
  });

  it('refuses an answer that is not a file', async () => {
    const { client } = await start(201, '{"id":1}');
    await expect(client.upload('p', new Blob(['a']), 'a', upload())).rejects.toThrow('Unexpected');
  });

  it('can be cancelled, and names a lost network', async () => {
    const { client, seen } = await start(201, '{}');
    const controller = new AbortController();
    const running = client.upload('p', new Blob(['a']), 'a', upload(controller.signal));
    controller.abort();
    await expect(running).rejects.toMatchObject({ name: 'AbortError' });
    await expect(client.upload('p', new Blob(['a']), 'a', upload(controller.signal)))
      .rejects //
      .toMatchObject({ name: 'AbortError' });
    expect(seen).toEqual([]);
    const offline = createFileClient({
      baseUrl: 'http://127.0.0.1:1',
      workspaceId: 'w',
      subject: SUBJECT,
    });
    await expect(offline.settings()).rejects.toMatchObject({ code: 'network_error' });
  });
});
