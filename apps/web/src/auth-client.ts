import { ApiClientError, isValidStubSubject, parseErrorMessage } from './api.js';

export interface AuthConfig {
  readonly oidc: boolean;
  readonly stub: boolean;
  /** Both are set when `oidc` is `true`. */
  readonly providerName: string | null;
  readonly loginUrl: string | null;
}

export interface SessionUser {
  readonly id: string;
  readonly displayName: string;
  readonly email: string | null;
}

/** What the shell shows of the signed-in user. */
export type SessionProfile = Pick<SessionUser, 'displayName' | 'email'>;

export interface WebAuthClientOptions {
  readonly baseUrl?: string;
  readonly fetchImpl?: typeof fetch;
}

export interface WebAuthClient {
  getConfig(): Promise<AuthConfig>;
  /** Resolves with `null` when nobody is signed in. */
  getSession(): Promise<SessionUser | null>;
  logout(): Promise<void>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isStringOrNull(value: unknown): value is string | null {
  return value === null || typeof value === 'string';
}

function parseAuthConfig(value: unknown): AuthConfig {
  const message = 'Invalid auth config response';
  if (!isRecord(value)) throw new Error(message);
  const { oidc, stub, providerName, loginUrl } = value;
  if (
    typeof oidc !== 'boolean' ||
    typeof stub !== 'boolean' ||
    !isStringOrNull(providerName) ||
    !isStringOrNull(loginUrl)
  ) {
    throw new Error(message);
  }
  return { oidc, stub, providerName, loginUrl };
}

function parseSessionUser(value: unknown): SessionUser {
  const message = 'Invalid auth session response';
  const user = isRecord(value) ? value['user'] : undefined;
  if (!isRecord(user)) throw new Error(message);
  const { id, displayName, email } = user;
  // The ID becomes the subject of every API client, and those refuse an invalid one.
  if (
    typeof id !== 'string' ||
    !isValidStubSubject(id) ||
    typeof displayName !== 'string' ||
    !isStringOrNull(email)
  ) {
    throw new Error(message);
  }
  return { id, displayName, email };
}

/** A proxy or an older server can answer 200 with HTML. The parsers refuse `undefined`. */
async function readJson(res: Response): Promise<unknown> {
  return res.json().catch(() => undefined);
}

async function requestError(res: Response): Promise<ApiClientError> {
  const failure = await parseErrorMessage(res);
  return new ApiClientError(failure.message, res.status, failure.code);
}

/** The session is an HTTP-only cookie, which the browser sends by itself to the same origin. */
export function createWebAuthClient(options: WebAuthClientOptions = {}): WebAuthClient {
  const rawBase = options.baseUrl ?? '';
  let baseEnd = rawBase.length;
  while (baseEnd > 0 && rawBase.charCodeAt(baseEnd - 1) === 47) {
    baseEnd -= 1;
  }
  const base = rawBase.slice(0, baseEnd);
  const fetchImpl: typeof fetch =
    options.fetchImpl ?? ((input, init) => globalThis.fetch(input, init));

  const send = async (path: string, method: 'GET' | 'POST'): Promise<Response> => {
    try {
      return await fetchImpl(`${base}/v1/auth/${path}`, {
        method,
        headers: { accept: 'application/json' },
      });
    } catch {
      throw new ApiClientError('Could not reach the API', 0, 'network_error');
    }
  };

  return {
    async getConfig() {
      const res = await send('config', 'GET');
      if (!res.ok) throw await requestError(res);
      return parseAuthConfig(await readJson(res));
    },
    async getSession() {
      const res = await send('session', 'GET');
      if (res.status === 401) return null;
      if (!res.ok) throw await requestError(res);
      return parseSessionUser(await readJson(res));
    },
    async logout() {
      const res = await send('logout', 'POST');
      if (!res.ok) throw await requestError(res);
    },
  };
}
