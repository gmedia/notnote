import { ApiClientError, isValidStubSubject, parseErrorMessage } from './api.js';

export interface ApiTokenItem {
  readonly id: string;
  readonly name: string;
  /** The first characters of the token, which tell it apart but cannot be used to sign in. */
  readonly prefix: string;
  readonly createdAt: string;
  /** `null` until the first use. */
  readonly lastUsedAt: string | null;
}

export interface CreatedApiToken {
  /** The secret itself. The API sends it only in this one answer. */
  readonly token: string;
  readonly apiToken: ApiTokenItem;
}

export interface ApiTokenClientOptions {
  readonly subject: string;
  readonly baseUrl?: string;
  readonly fetchImpl?: typeof fetch;
}

export interface ApiTokenClient {
  /** The tokens of the user, newest first. */
  list(): Promise<readonly ApiTokenItem[]>;
  create(name: string): Promise<CreatedApiToken>;
  revoke(tokenId: string): Promise<void>;
}

const INVALID_LIST = 'Invalid API tokens response';
const INVALID_TOKEN = 'Invalid API token response';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isTimestamp(value: unknown): value is string {
  return typeof value === 'string' && !Number.isNaN(Date.parse(value));
}

function parseItem(value: unknown, message: string): ApiTokenItem {
  if (
    !isRecord(value) ||
    typeof value['id'] !== 'string' ||
    typeof value['name'] !== 'string' ||
    typeof value['prefix'] !== 'string' ||
    !isTimestamp(value['createdAt']) ||
    !(value['lastUsedAt'] === null || isTimestamp(value['lastUsedAt']))
  ) {
    throw new Error(message);
  }
  return {
    id: value['id'],
    name: value['name'],
    prefix: value['prefix'],
    createdAt: value['createdAt'],
    lastUsedAt: value['lastUsedAt'],
  };
}

async function readJson(res: Response, message: string): Promise<unknown> {
  try {
    return await res.json();
  } catch {
    throw new Error(message);
  }
}

export function createApiTokenClient(options: ApiTokenClientOptions): ApiTokenClient {
  const subject = options.subject;
  if (!isValidStubSubject(subject)) throw new Error('Invalid stub subject');
  const rawBase = options.baseUrl ?? '';
  let baseEnd = rawBase.length;
  while (baseEnd > 0 && rawBase.charCodeAt(baseEnd - 1) === 47) {
    baseEnd -= 1;
  }
  const tokensUrl = `${rawBase.slice(0, baseEnd)}/v1/auth/tokens`;
  const fetchImpl: typeof fetch =
    options.fetchImpl ?? ((input, init) => globalThis.fetch(input, init));

  const send = async (
    path: string,
    method: 'GET' | 'POST' | 'DELETE',
    body?: Readonly<Record<string, string>>,
  ): Promise<Response> => {
    const headers: Record<string, string> = {
      accept: 'application/json',
      authorization: `Bearer stub:${subject}`,
    };
    if (body !== undefined) headers['content-type'] = 'application/json';
    let res: Response;
    try {
      res = await fetchImpl(`${tokensUrl}${path}`, {
        method,
        headers,
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    } catch {
      throw new ApiClientError('Could not reach the API', 0, 'network_error');
    }
    if (!res.ok) {
      const failure = await parseErrorMessage(res);
      throw new ApiClientError(failure.message, res.status, failure.code);
    }
    return res;
  };

  return {
    async list() {
      const data = await readJson(await send('', 'GET'), INVALID_LIST);
      if (!isRecord(data) || !Array.isArray(data['tokens'])) throw new Error(INVALID_LIST);
      return data['tokens'].map((item: unknown) => parseItem(item, INVALID_LIST));
    },
    async create(name) {
      const data = await readJson(await send('', 'POST', { name }), INVALID_TOKEN);
      if (!isRecord(data) || typeof data['token'] !== 'string' || data['token'] === '') {
        throw new Error(INVALID_TOKEN);
      }
      return { token: data['token'], apiToken: parseItem(data['apiToken'], INVALID_TOKEN) };
    },
    async revoke(tokenId) {
      await send(`/${encodeURIComponent(tokenId)}`, 'DELETE');
    },
  };
}
