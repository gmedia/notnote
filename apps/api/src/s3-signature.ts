import { createHash, createHmac } from 'node:crypto';

/* AWS Signature Version 4 for S3, with the headers of a request and the chunks of a streamed body. */

const ALGORITHM = 'AWS4-HMAC-SHA256';

/** The body is signed chunk by chunk, so its hash need not be known before it is sent. */
export const STREAMING_PAYLOAD = 'STREAMING-AWS4-HMAC-SHA256-PAYLOAD';

export interface S3Credentials {
  readonly region: string;
  readonly accessKeyId: string;
  readonly secretAccessKey: string;
}

export interface S3Request {
  readonly method: string;
  /** The path must be encoded already. */
  readonly url: URL;
  /** Names in lower case. All of them are signed. */
  readonly headers?: Readonly<Record<string, string>>;
  /** The SHA-256 of the body, or `STREAMING_PAYLOAD`. */
  readonly payloadHash: string;
}

export interface SignedRequest {
  readonly headers: Readonly<Record<string, string>>;
  /** Signs the chunks of a streamed body. Each signature contains the one before it. */
  signChunk(chunk: Uint8Array): string;
}

export function sha256(data: string | Uint8Array): string {
  return createHash('sha256').update(data).digest('hex');
}

export const EMPTY_SHA256 = sha256('');

function hmac(key: string | Buffer, data: string): Buffer {
  return createHmac('sha256', key).update(data).digest();
}

function encode(value: string): string {
  return encodeURIComponent(value).replace(
    /[!'()*]/g,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

function canonicalQuery(url: URL): string {
  return [...url.searchParams]
    .map(([name, value]) => `${encode(name)}=${encode(value)}`)
    .sort()
    .join('&');
}

export function signRequest(
  { method, url, headers = {}, payloadHash }: S3Request,
  { region, accessKeyId, secretAccessKey }: S3Credentials,
  now: Date,
): SignedRequest {
  const time = now.toISOString().replace(/[-:]|\.\d+/g, '');
  const day = time.slice(0, 8);
  const scope = `${day}/${region}/s3/aws4_request`;
  const all: Record<string, string> = {
    ...headers,
    host: url.host,
    'x-amz-content-sha256': payloadHash,
    'x-amz-date': time,
  };
  const names = Object.keys(all).sort();
  const signedHeaders = names.join(';');
  const canonicalRequest = [
    method,
    url.pathname,
    canonicalQuery(url),
    ...names.map((name) => `${name}:${(all[name] ?? '').trim()}`),
    '',
    signedHeaders,
    payloadHash,
  ].join('\n');

  const key = [day, region, 's3', 'aws4_request'].reduce<Buffer>(
    (previous, part) => hmac(previous, part),
    Buffer.from(`AWS4${secretAccessKey}`),
  );
  const sign = (...lines: readonly string[]): string => hmac(key, lines.join('\n')).toString('hex');

  let previous = sign(ALGORITHM, time, scope, sha256(canonicalRequest));
  const authorization = `${ALGORITHM} Credential=${accessKeyId}/${scope},SignedHeaders=${signedHeaders},Signature=${previous}`;
  return {
    headers: { ...all, authorization },
    signChunk(chunk) {
      const lines = [time, scope, previous, EMPTY_SHA256, sha256(chunk)];
      previous = sign(`${ALGORITHM}-PAYLOAD`, ...lines);
      return previous;
    },
  };
}
