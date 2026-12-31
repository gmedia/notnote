import { request as httpRequest, type IncomingMessage } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { NotNoteError } from '@notnote/shared';
import {
  EMPTY_SHA256,
  STREAMING_PAYLOAD,
  signRequest,
  type S3Credentials,
  type SignedRequest,
} from './s3-signature.js';

/** The first and the last byte, both included. */
export interface ByteRange {
  readonly start: number;
  readonly end: number;
}

export interface ObjectStorage {
  /** Stores a body of exactly `size` bytes. If it has another length or breaks off, nothing is stored. */
  put(
    key: string,
    body: AsyncIterable<Uint8Array>,
    size: number,
    signal?: AbortSignal,
  ): Promise<void>;
  get(key: string, range?: ByteRange, signal?: AbortSignal): Promise<Readable>;
  /** Succeeds also when there is no such object. */
  delete(key: string, signal?: AbortSignal): Promise<void>;
}

export interface S3Settings extends S3Credentials {
  readonly endpoint: URL;
  readonly bucket: string;
  /** The bucket is in the path and not in the host name. */
  readonly forcePathStyle: boolean;
}

type Environment = Readonly<Record<string, string | undefined>>;

interface Call {
  readonly method: 'GET' | 'PUT' | 'DELETE';
  readonly key: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly body?: AsyncIterable<Uint8Array>;
  readonly size?: number;
  readonly signal?: AbortSignal | undefined;
}

const CHUNK_BYTES = 65_536;
const SIGNATURE_LENGTH = 64;
const CHUNK_EXTENSION = ';chunk-signature=';
const LINE_END = '\r\n';
/** A storage that sends and takes nothing for so long is not waited for. */
const IDLE_LIMIT_MS = 60_000;

const REQUIRED = ['S3_ENDPOINT', 'S3_BUCKET', 'S3_ACCESS_KEY_ID', 'S3_SECRET_ACCESS_KEY'] as const;

/** Returns undefined without any of the settings. A part of them is a mistake, not a choice. */
export function readS3Settings(env: Environment): S3Settings | undefined {
  const read = (name: string): string => env[name]?.trim() ?? '';
  const invalid = (message: string): NotNoteError =>
    new NotNoteError('invalid_storage_settings', message);
  const missing = REQUIRED.filter((name) => read(name) === '');
  if (missing.length === REQUIRED.length) return undefined;
  if (missing.length > 0) throw invalid(`File storage also needs ${missing.join(', ')}`);

  const text = read('S3_ENDPOINT');
  const endpoint = URL.canParse(text) ? new URL(text) : null;
  if (
    endpoint === null ||
    !['http:', 'https:'].includes(endpoint.protocol) ||
    endpoint.href !== `${endpoint.origin}/`
  )
    throw invalid('S3_ENDPOINT must be an http or https origin without path and credentials');
  const bucket = read('S3_BUCKET');
  if (!/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(bucket))
    throw invalid('S3_BUCKET must be a valid bucket name');
  const pathStyle = read('S3_FORCE_PATH_STYLE');
  if (!['', 'true', 'false'].includes(pathStyle))
    throw invalid("S3_FORCE_PATH_STYLE must be 'true' or 'false'");
  return {
    endpoint,
    bucket,
    region: read('S3_REGION') || 'us-east-1',
    accessKeyId: read('S3_ACCESS_KEY_ID'),
    secretAccessKey: read('S3_SECRET_ACCESS_KEY'),
    forcePathStyle: pathStyle === 'true',
  };
}

export function objectUrl(
  { endpoint, bucket, forcePathStyle }: Pick<S3Settings, 'endpoint' | 'bucket' | 'forcePathStyle'>,
  key: string,
): URL {
  if (forcePathStyle) return new URL(`/${bucket}/${key}`, endpoint);
  return new URL(`/${key}`, `${endpoint.protocol}//${bucket}.${endpoint.host}`);
}

/** The size of a body after `signedChunks`, which a server needs before the first byte. */
export function signedLength(size: number): number {
  const frame = (bytes: number): number =>
    bytes.toString(16).length +
    CHUNK_EXTENSION.length +
    SIGNATURE_LENGTH +
    2 * LINE_END.length +
    bytes;
  const rest = size % CHUNK_BYTES;
  const full = (size - rest) / CHUNK_BYTES;
  return full * frame(CHUNK_BYTES) + (rest === 0 ? 0 : frame(rest)) + frame(0);
}

/** Keeps at most one chunk in memory. The last chunk is empty and says that nothing is missing. */
export async function* signedChunks(
  body: AsyncIterable<Uint8Array>,
  size: number,
  sign: SignedRequest['signChunk'],
): AsyncGenerator<Buffer, void, undefined> {
  const frame = (chunk: Buffer): Buffer => {
    const start = `${chunk.length.toString(16)}${CHUNK_EXTENSION}${sign(chunk)}${LINE_END}`;
    return Buffer.concat([Buffer.from(start), chunk, Buffer.from(LINE_END)]);
  };
  let parts: Uint8Array[] = [];
  let waiting = 0;
  let total = 0;
  for await (const part of body) {
    total += part.length;
    if (total > size) break;
    for (let rest = part; rest.length > 0;) {
      const taken = rest.subarray(0, CHUNK_BYTES - waiting);
      parts.push(taken);
      waiting += taken.length;
      rest = rest.subarray(taken.length);
      if (waiting < CHUNK_BYTES) continue;
      yield frame(Buffer.concat(parts));
      parts = [];
      waiting = 0;
    }
  }
  // Without the last chunk the storage refuses the object.
  if (total !== size) throw new Error('The body does not have the announced size');
  if (waiting > 0) yield frame(Buffer.concat(parts));
  yield frame(Buffer.alloc(0));
}

export function createS3Storage(settings: S3Settings): ObjectStorage {
  function send({ method, key, headers = {}, body, size = 0, signal }: Call) {
    const url = objectUrl(settings, key);
    const streamed = {
      'content-encoding': 'aws-chunked',
      'content-length': String(signedLength(size)),
      'x-amz-decoded-content-length': String(size),
    };
    const signed = signRequest(
      {
        method,
        url,
        headers: body === undefined ? headers : { ...headers, ...streamed },
        payloadHash: body === undefined ? EMPTY_SHA256 : STREAMING_PAYLOAD,
      },
      settings,
      new Date(),
    );
    return new Promise<IncomingMessage>((resolve, reject) => {
      const request = (url.protocol === 'https:' ? httpsRequest : httpRequest)(url, {
        method,
        headers: signed.headers,
        ...(signal === undefined ? {} : { signal }),
      });
      request.setTimeout(IDLE_LIMIT_MS, () =>
        request.destroy(new Error('The file storage did not answer in time')),
      );
      request.on('response', resolve);
      request.on('error', reject);
      if (body === undefined) request.end();
      // The storage can refuse before it has read everything, so its answer does not wait for this.
      else
        pipeline(Readable.from(signedChunks(body, size, signed.signChunk)), request).catch(reject);
    });
  }

  /** Neither the address nor the answer of the storage is in the error, because it can reach a log. */
  function expectStatus(call: Call, answer: IncomingMessage, ...expected: number[]): void {
    const { statusCode = 0 } = answer;
    if (expected.includes(statusCode)) return;
    answer.destroy();
    throw new Error(`The file storage answered ${call.method} with status ${statusCode}`);
  }

  return {
    async put(key, body, size, signal) {
      const headers = { 'content-type': 'application/octet-stream' };
      const call: Call = { method: 'PUT', key, headers, body, size, signal };
      const answer = await send(call);
      expectStatus(call, answer, 200);
      answer.resume();
    },
    async get(key, range, signal) {
      const headers = range === undefined ? {} : { range: `bytes=${range.start}-${range.end}` };
      const call: Call = { method: 'GET', key, headers, signal };
      const answer = await send(call);
      expectStatus(call, answer, range === undefined ? 200 : 206);
      return answer;
    },
    async delete(key, signal) {
      const call: Call = { method: 'DELETE', key, signal };
      const answer = await send(call);
      expectStatus(call, answer, 200, 204, 404);
      answer.resume();
    },
  };
}
