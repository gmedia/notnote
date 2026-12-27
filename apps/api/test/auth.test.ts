import { once } from 'node:events';
import type { Server } from 'node:http';
import { connect } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { parseStubSubject, resolveStubUserId, uuidV5 } from '../src/auth';
import { createInMemoryWorkspacePageStore } from '../src/in-memory-store';
import type { WorkspacePageStore } from '../src/repository';
import { createApiServer } from '../src/server';

interface SpyStore {
  readonly store: WorkspacePageStore;
  calls: number;
}

function makeSpyStore(): SpyStore {
  const inner = createInMemoryWorkspacePageStore();
  const spy: SpyStore = {
    store: {
      async listWorkspaces(userId) {
        spy.calls += 1;
        return inner.listWorkspaces(userId);
      },
      async createWorkspace(userId, input) {
        spy.calls += 1;
        return inner.createWorkspace(userId, input);
      },
      async listPages(userId, workspaceId) {
        spy.calls += 1;
        return inner.listPages(userId, workspaceId);
      },
      async createPage(userId, workspaceId, input) {
        spy.calls += 1;
        return inner.createPage(userId, workspaceId, input);
      },
      async updatePage(userId, pageId, patch) {
        spy.calls += 1;
        return inner.updatePage(userId, pageId, patch);
      },
      async deletePage(userId, pageId) {
        spy.calls += 1;
        return inner.deletePage(userId, pageId);
      },
    },
    calls: 0,
  };
  return spy;
}

interface RawResponse {
  status: number;
  headers: Record<string, string>;
  body: string;
}

function parseRawHttp(raw: string): RawResponse {
  const separator = raw.indexOf('\r\n\r\n');
  if (separator < 0) {
    throw new Error(`Incomplete HTTP response: ${raw}`);
  }
  const head = raw.slice(0, separator).split('\r\n');
  const statusLine = head[0] ?? '';
  const status = Number(statusLine.split(' ')[1]);
  const headers: Record<string, string> = {};
  for (const line of head.slice(1)) {
    const colon = line.indexOf(':');
    if (colon > 0) {
      headers[line.slice(0, colon).trim().toLowerCase()] = line.slice(colon + 1).trim();
    }
  }
  let body = raw.slice(separator + 4);
  if (headers['transfer-encoding'] === 'chunked') {
    body = '';
  }
  return { status, headers, body };
}

function rawRequest(port: number, rawLines: string, body = ''): Promise<RawResponse> {
  return new Promise((resolve, reject) => {
    const socket = connect(port, '127.0.0.1');
    let received = '';
    socket.setEncoding('utf8');
    socket.setTimeout(3000, () => {
      socket.destroy();
      reject(new Error('Timed out waiting for raw HTTP response'));
    });
    socket.on('connect', () => {
      socket.write(`${rawLines}\r\nConnection: close\r\n\r\n${body}`);
    });
    socket.on('data', (chunk) => {
      received += chunk;
    });
    socket.on('error', reject);
    socket.on('close', () => {
      try {
        resolve(parseRawHttp(received));
      } catch (error) {
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  });
}

const cleanups: (() => Promise<unknown> | void)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup();
  }
});

async function startServer(store: WorkspacePageStore) {
  const server: Server = createApiServer({ store });
  cleanups.push(
    () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        if (!server.listening) {
          resolve();
          return;
        }
        server.close(() => resolve());
      }),
  );
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (address === null || typeof address === 'string') {
    throw new Error('Expected TCP address');
  }
  return { server, port: address.port, url: `http://127.0.0.1:${address.port}` };
}

describe('resolveStubUserId and uuidV5', () => {
  it('lowercases UUID subjects directly', () => {
    expect(resolveStubUserId('550E8400-E29B-41D4-A716-446655440000')).toBe(
      '550e8400-e29b-41d4-a716-446655440000',
    );
  });

  it('maps non-UUID subjects to pinned RFC 9562 UUIDv5 values', () => {
    expect(resolveStubUserId('alice')).toBe('3325dac9-eeca-530a-ae2a-47706b0a0118');
    expect(resolveStubUserId('bob')).toBe('fa33abcd-01d1-59aa-b397-5b0e213736ce');
  });

  it('matches the RFC 9562 DNS namespace primitive vector and version/variant bits', () => {
    const value = uuidV5('6ba7b810-9dad-11d1-80b4-00c04fd430c8', 'www.example.com');
    expect(value).toBe('2ed6657d-e927-568b-95e1-2665a8aea6a2');
    expect(resolveStubUserId('alice')).toBe(resolveStubUserId('alice'));
    expect(resolveStubUserId('alice')).not.toBe(resolveStubUserId('bob'));
    for (const id of [resolveStubUserId('alice'), resolveStubUserId('bob')]) {
      expect(id[14]).toBe('5');
      expect(id[19]).toMatch(/^[89ab]$/);
    }
  });
});

describe('stub bearer header grammar over real HTTP', () => {
  const protectedRequests = [
    { method: 'GET', path: '/v1/workspaces' },
    { method: 'POST', path: '/v1/workspaces', body: '{"name":"N","slug":"s-unique-auth"}' },
    {
      method: 'GET',
      path: '/v1/workspaces/550e8400-e29b-41d4-a716-446655440000/pages',
    },
    {
      method: 'POST',
      path: '/v1/workspaces/550e8400-e29b-41d4-a716-446655440000/pages',
      body: '{"title":"T"}',
    },
    {
      method: 'PATCH',
      path: '/v1/pages/550e8400-e29b-41d4-a716-446655440000',
      body: '{"title":"T2"}',
    },
    { method: 'DELETE', path: '/v1/pages/550e8400-e29b-41d4-a716-446655440000' },
  ];

  const badHeaders: (string | undefined)[] = [
    undefined,
    '',
    'Basic dGVzdA==',
    'Bearer alice',
    'Bearer token-stub:x',
    'Bearer stub:',
    'Bearer stub:a b',
    'Bearer stub:distinctive-suffix-991, Bearer stub:other',
    'Bearer stub:distinctive-suffix-991 extra',
    'Bearer STUB:distinctive-suffix-991',
    'Bearer stub:distinctive-suffix-991\textra',
    'Bearer\tstub:distinctive-suffix-991',
    'Digest username="stub:distinctive-suffix-991"',
  ];

  for (const badHeader of badHeaders) {
    it(`rejects header ${JSON.stringify(badHeader)} on all 6 routes with 401 and zero store calls`, async () => {
      const spy = makeSpyStore();
      const { port } = await startServer(spy.store);

      for (const target of protectedRequests) {
        const lines = [
          `${target.method} ${target.path} HTTP/1.1`,
          'Host: 127.0.0.1',
          ...(badHeader === undefined ? [] : [`Authorization: ${badHeader}`]),
          ...(target.body === undefined
            ? []
            : [`Content-Length: ${Buffer.byteLength(target.body)}`]),
        ];
        const result = await rawRequest(port, lines.join('\r\n'), target.body ?? '');
        expect(result.status).toBe(401);
        expect(result.headers['content-type']).toBe('application/json');
        expect(result.headers['cache-control']).toBe('no-store');
        expect(result.headers['www-authenticate']).toBe('Bearer');
        expect(result.headers['connection']).toBe('close');
        const parsed = JSON.parse(result.body) as { error: { code: string } };
        expect(parsed.error.code).toBe('invalid_token');
        expect(result.body).not.toContain('distinctive-suffix-991');
      }
      expect(spy.calls).toBe(0);
    });
  }

  it('rejects leading-space header values and duplicate Authorization lines via raw sockets', async () => {
    const spy = makeSpyStore();
    const { port } = await startServer(spy.store);

    const leadingSpace = await rawRequest(
      port,
      'GET /v1/workspaces HTTP/1.1\r\nHost: 127.0.0.1\r\nAuthorization:  stub:alice ',
    );
    expect(leadingSpace.status).toBe(401);

    const duplicate = await rawRequest(
      port,
      'GET /v1/workspaces HTTP/1.1\r\nHost: 127.0.0.1\r\nAuthorization: Bearer stub:alice\r\nAuthorization: Bearer stub:alice',
    );
    expect(duplicate.status).toBe(401);
    expect(duplicate.headers['www-authenticate']).toBe('Bearer');
    expect(spy.calls).toBe(0);
  });

  it('rejects boundary whitespace and control characters in parseStubSubject directly', () => {
    expect(parseStubSubject('Bearer stub:alice ')).toBeNull();
    expect(parseStubSubject('Bearer stub:alice\t')).toBeNull();
    expect(parseStubSubject(' Bearer stub:alice')).toBeNull();
    expect(parseStubSubject('Bearer stub:a\tb')).toBeNull();
    expect(parseStubSubject('Bearer stub:a\u0000b')).toBeNull();
    expect(parseStubSubject('Bearer stub:a\x7fb')).toBeNull();
    expect(parseStubSubject('Bearer stub:a,b')).toBeNull();
    expect(parseStubSubject('bearer stub:alice')).toBe('alice');
    expect(parseStubSubject('Bearer   stub:alice')).toBe('alice');
  });

  it('accepts case-insensitive bearer scheme and multiple spaces between scheme and token', async () => {
    const spy = makeSpyStore();
    const { url, port } = await startServer(spy.store);

    const lowerScheme = await fetch(`${url}/v1/workspaces`, {
      headers: { authorization: 'bearer stub:alice' },
    });
    expect(lowerScheme.status).toBe(200);
    expect(await lowerScheme.json()).toEqual([]);

    const multiSpace = await rawRequest(
      port,
      'GET /v1/workspaces HTTP/1.1\r\nHost: 127.0.0.1\r\nAuthorization: Bearer   stub:alice@example.com',
    );
    expect(multiSpace.status).toBe(200);
    expect(spy.calls).toBe(2);
  });
});
