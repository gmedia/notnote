import { once } from 'node:events';
import { createServer, type IncomingMessage } from 'node:http';
import { sha256, signRequest } from '../src/s3-signature.ts';
import type { S3Settings } from '../src/s3-storage.ts';

/** A small S3 server that refuses every request and every chunk with a wrong signature. */
export interface FakeS3 {
  readonly settings: S3Settings;
  /** By key, without the bucket. */
  readonly objects: Map<string, Buffer>;
  /** Every request, for example `PUT key`. */
  readonly requests: string[];
  /** Return a status to fail with, before the body is read. */
  onRequest: (method: string, key: string) => number | undefined | Promise<number | undefined>;
  close(): Promise<void>;
}

const CREDENTIALS = { region: 'test-1', accessKeyId: 'fake-id', secretAccessKey: 'fake-secret' };
const BUCKET = 'fake-bucket';

function verify(request: IncomingMessage, url: URL): (chunk: Buffer) => string {
  const { headers, method = '' } = request;
  const authorization = headers.authorization ?? '';
  const names = /SignedHeaders=([^,]+)/.exec(authorization)?.[1]?.split(';') ?? [];
  const time = String(headers['x-amz-date']);
  const iso = time.replace(/^(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)Z$/, '$1-$2-$3T$4:$5:$6Z');
  const signed = signRequest(
    {
      method,
      url,
      headers: Object.fromEntries(names.map((name) => [name, String(headers[name])])),
      payloadHash: String(headers['x-amz-content-sha256']),
    },
    CREDENTIALS,
    new Date(iso),
  );
  if (signed.headers['authorization'] !== authorization) throw new Error('403');
  if (Math.abs(Date.now() - Date.parse(iso)) > 900_000) throw new Error('403');
  // All headers that change what is stored must be signed.
  for (const name of ['range', 'content-type', 'content-encoding', 'x-amz-decoded-content-length'])
    if (headers[name] !== undefined && !names.includes(name)) throw new Error('403');
  return signed.signChunk;
}

function readChunks(body: Buffer, sign: (chunk: Buffer) => string): Buffer {
  const chunks: Buffer[] = [];
  for (let at = 0; ;) {
    const lineEnd = body.indexOf('\r\n', at);
    const [size = '', signature] = body.toString('latin1', at, lineEnd).split(';chunk-signature=');
    const start = lineEnd + 2;
    const chunk = body.subarray(start, start + Number.parseInt(size, 16));
    if (lineEnd < 0 || sign(chunk) !== signature) throw new Error('403');
    chunks.push(chunk);
    at = start + chunk.length + 2;
    if (chunk.length === 0) {
      if (at !== body.length) throw new Error('400');
      return Buffer.concat(chunks);
    }
  }
}

export async function startFakeS3(): Promise<FakeS3> {
  const objects = new Map<string, Buffer>();
  const requests: string[] = [];
  const server = createServer((request, response) => {
    void (async () => {
      const url = new URL(request.url ?? '/', `http://${request.headers.host}`);
      const method = request.method ?? '';
      const key = url.pathname.slice(`/${BUCKET}/`.length);
      requests.push(`${method} ${key}`);
      const sign = verify(request, url);
      const failure = await fake.onRequest(method, key);
      if (failure !== undefined) throw new Error(String(failure));
      const parts: Buffer[] = [];
      for await (const part of request) parts.push(part as Buffer);
      const stored = objects.get(key);
      if (method === 'PUT') {
        const body = readChunks(Buffer.concat(parts), sign);
        if (body.length !== Number(request.headers['x-amz-decoded-content-length']))
          throw new Error('400');
        objects.set(key, body);
        response.end();
      } else if (method === 'DELETE') {
        objects.delete(key);
        response.writeHead(204).end();
      } else if (stored === undefined) throw new Error('404');
      else {
        const [, start, end] = /^bytes=(\d+)-(\d+)$/.exec(request.headers.range ?? '') ?? [];
        if (start === undefined) response.end(stored);
        else response.writeHead(206).end(stored.subarray(Number(start), Number(end) + 1));
      }
    })().catch((error: unknown) => {
      const status = error instanceof Error ? Number(error.message) : Number.NaN;
      if (Number.isNaN(status)) request.destroy();
      else response.writeHead(status).end('<Error>a detail that no client may see</Error>');
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('Expected a TCP address');
  const fake: FakeS3 = {
    settings: {
      ...CREDENTIALS,
      endpoint: new URL(`http://127.0.0.1:${address.port}`),
      bucket: BUCKET,
      forcePathStyle: true,
    },
    objects,
    requests,
    onRequest: () => undefined,
    close: async () => {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    },
  };
  return fake;
}

export const hashOf = (bytes: Uint8Array): string => sha256(bytes);
