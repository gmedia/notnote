import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { NotNoteError } from '@notnote/shared';
import type { Pool } from 'pg';
import { isPlainObject } from './database-rows.js';
import { PROVISION_USER_SQL } from './postgres-store.js';
import { isUuid } from './repository.js';

export const PERSONAL_TOKEN_PREFIX = 'ntn_';
export const PERSONAL_TOKEN_PATTERN = /^ntn_[A-Za-z0-9_-]{43}$/;

const PERSONAL_TOKEN_RANDOM_BYTES = 32;
const PERSONAL_TOKEN_DISPLAY_PREFIX_LENGTH = 12;
const PERSONAL_TOKEN_NAME_MAX_LENGTH = 100;
const PERSONAL_TOKEN_NAME_MESSAGE = 'name must be 1 to 100 characters without control characters';
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f-\u009f]/;

export const LIST_PERSONAL_TOKENS_SQL =
  'SELECT id, name, token_prefix, created_at, last_used_at FROM api_tokens WHERE user_id = $1 ORDER BY created_at DESC, id ASC';
export const INSERT_PERSONAL_TOKEN_SQL =
  'INSERT INTO api_tokens (id, user_id, name, token_hash, token_prefix) VALUES ($1, $2, $3, $4, $5) RETURNING id, name, token_prefix, created_at, last_used_at';
export const DELETE_PERSONAL_TOKEN_SQL =
  'DELETE FROM api_tokens WHERE id = $1 AND user_id = $2 RETURNING id';
export const FIND_PERSONAL_TOKEN_BY_HASH_SQL =
  'SELECT id, user_id FROM api_tokens WHERE token_hash = $1';
export const TOUCH_PERSONAL_TOKEN_SQL = 'UPDATE api_tokens SET last_used_at = now() WHERE id = $1';

export interface PersonalTokenDto {
  readonly id: string;
  readonly name: string;
  readonly prefix: string;
  readonly createdAt: string;
  readonly lastUsedAt: string | null;
}

export interface CreatedPersonalToken {
  readonly token: string;
  readonly apiToken: PersonalTokenDto;
}

export interface PersonalTokenStore {
  list(userId: string): Promise<readonly PersonalTokenDto[]>;
  create(userId: string, name: string): Promise<CreatedPersonalToken>;
  revoke(userId: string, tokenId: string): Promise<boolean>;
  resolve(token: string): Promise<string | null>;
}

export interface InMemoryPersonalTokenStoreOptions {
  readonly now?: () => Date;
  readonly createId?: () => string;
}

export interface PostgresPersonalTokenStoreOptions {
  readonly adminPool: Pool;
  /** Accepted for parity with the in-memory store; SQL timestamps use the database clock. */
  readonly now?: () => Date;
}

function generatePersonalToken(): string {
  return `${PERSONAL_TOKEN_PREFIX}${randomBytes(PERSONAL_TOKEN_RANDOM_BYTES).toString('base64url')}`;
}

function personalTokenPrefixOf(token: string): string {
  return token.slice(0, PERSONAL_TOKEN_DISPLAY_PREFIX_LENGTH);
}

export function hashPersonalToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

export function parsePersonalTokenName(body: unknown): string {
  if (
    !isPlainObject(body) ||
    Object.keys(body).length !== 1 ||
    !Object.hasOwn(body, 'name') ||
    typeof body['name'] !== 'string'
  ) {
    throw new NotNoteError('invalid_body', PERSONAL_TOKEN_NAME_MESSAGE);
  }
  const name = body['name'].trim();
  if (
    name.length < 1 ||
    name.length > PERSONAL_TOKEN_NAME_MAX_LENGTH ||
    CONTROL_CHARACTERS.test(name)
  ) {
    throw new NotNoteError('invalid_body', PERSONAL_TOKEN_NAME_MESSAGE);
  }
  return name;
}

export function parseBearerPersonalToken(
  authorization: string | undefined,
  headerLineCount = 1,
): string | null {
  if (authorization === undefined || headerLineCount !== 1) {
    return null;
  }
  const match = /^([^\s]+) +([^\s]+)$/.exec(authorization);
  if (match === null) {
    return null;
  }
  const scheme = match[1];
  const credential = match[2];
  if (scheme === undefined || credential === undefined) {
    return null;
  }
  if (scheme.toLowerCase() !== 'bearer') {
    return null;
  }
  if (!credential.startsWith(PERSONAL_TOKEN_PREFIX) || !PERSONAL_TOKEN_PATTERN.test(credential)) {
    return null;
  }
  return credential;
}

interface MemoryPersonalToken {
  readonly id: string;
  readonly userId: string;
  readonly name: string;
  readonly tokenHash: string;
  readonly prefix: string;
  readonly createdAt: string;
  lastUsedAt: string | null;
}

function toMemoryDto(token: MemoryPersonalToken): PersonalTokenDto {
  return {
    id: token.id,
    name: token.name,
    prefix: token.prefix,
    createdAt: token.createdAt,
    lastUsedAt: token.lastUsedAt,
  };
}

function compareNewestFirst(a: MemoryPersonalToken, b: MemoryPersonalToken): number {
  if (a.createdAt !== b.createdAt) {
    return a.createdAt < b.createdAt ? 1 : -1;
  }
  if (a.id !== b.id) {
    return a.id < b.id ? -1 : 1;
  }
  return 0;
}

export function createInMemoryPersonalTokenStore(
  options: InMemoryPersonalTokenStoreOptions = {},
): PersonalTokenStore {
  const now = options.now ?? (() => new Date());
  const createId = options.createId ?? randomUUID;
  const tokensById = new Map<string, MemoryPersonalToken>();
  const idByHash = new Map<string, string>();

  return {
    async list(userId: string): Promise<readonly PersonalTokenDto[]> {
      return [...tokensById.values()]
        .filter((token) => token.userId === userId)
        .sort(compareNewestFirst)
        .map(toMemoryDto);
    },

    async create(userId: string, name: string): Promise<CreatedPersonalToken> {
      const token = generatePersonalToken();
      const tokenHash = hashPersonalToken(token);
      const id = createId();
      const stored: MemoryPersonalToken = {
        id,
        userId,
        name,
        tokenHash,
        prefix: personalTokenPrefixOf(token),
        createdAt: now().toISOString(),
        lastUsedAt: null,
      };
      tokensById.set(id, stored);
      idByHash.set(tokenHash, id);
      return { token, apiToken: toMemoryDto(stored) };
    },

    async revoke(userId: string, tokenId: string): Promise<boolean> {
      const stored = tokensById.get(tokenId);
      if (stored === undefined || stored.userId !== userId) {
        return false;
      }
      tokensById.delete(tokenId);
      idByHash.delete(stored.tokenHash);
      return true;
    },

    async resolve(token: string): Promise<string | null> {
      if (!PERSONAL_TOKEN_PATTERN.test(token)) {
        return null;
      }
      const id = idByHash.get(hashPersonalToken(token));
      if (id === undefined) {
        return null;
      }
      const stored = tokensById.get(id);
      if (stored === undefined) {
        return null;
      }
      stored.lastUsedAt = now().toISOString();
      return stored.userId;
    },
  };
}

type PersonalTokenRow = {
  readonly id?: unknown;
  readonly name?: unknown;
  readonly token_prefix?: unknown;
  readonly created_at?: unknown;
  readonly last_used_at?: unknown;
};

function unexpectedPersonalTokenRow(): Error {
  return new Error('Unexpected API token row in database result');
}

function toIsoTimestamp(value: unknown): string {
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) {
      throw unexpectedPersonalTokenRow();
    }
    return value.toISOString();
  }
  if (typeof value === 'string') {
    const parsed = new Date(value);
    if (Number.isNaN(parsed.getTime())) {
      throw unexpectedPersonalTokenRow();
    }
    return parsed.toISOString();
  }
  throw unexpectedPersonalTokenRow();
}

function toPersonalTokenDto(row: PersonalTokenRow | undefined): PersonalTokenDto {
  if (row === undefined) {
    throw unexpectedPersonalTokenRow();
  }
  const { id, name, token_prefix: prefix, created_at: createdAt, last_used_at: lastUsedAt } = row;
  if (typeof id !== 'string' || typeof name !== 'string' || typeof prefix !== 'string') {
    throw unexpectedPersonalTokenRow();
  }
  if (lastUsedAt === undefined) {
    throw unexpectedPersonalTokenRow();
  }
  return {
    id: id.toLowerCase(),
    name,
    prefix,
    createdAt: toIsoTimestamp(createdAt),
    lastUsedAt: lastUsedAt === null ? null : toIsoTimestamp(lastUsedAt),
  };
}

function requireUserId(userId: string): string {
  if (!isUuid(userId)) {
    throw new NotNoteError('invalid_body', 'userId must be a valid UUID');
  }
  return userId.toLowerCase();
}

export function createPostgresPersonalTokenStore(
  options: PostgresPersonalTokenStoreOptions,
): PersonalTokenStore {
  const adminPool = options.adminPool;

  return {
    async list(userId: string): Promise<readonly PersonalTokenDto[]> {
      const uid = requireUserId(userId);
      const result = await adminPool.query<PersonalTokenRow>(LIST_PERSONAL_TOKENS_SQL, [uid]);
      return result.rows.map(toPersonalTokenDto);
    },

    async create(userId: string, name: string): Promise<CreatedPersonalToken> {
      const uid = requireUserId(userId);
      // A stub user is stored with their first workspace; a token can be the first thing they create.
      await adminPool.query(PROVISION_USER_SQL, [uid, `stub:${uid}`, uid]);
      const token = generatePersonalToken();
      const result = await adminPool.query<PersonalTokenRow>(INSERT_PERSONAL_TOKEN_SQL, [
        randomUUID(),
        uid,
        name,
        hashPersonalToken(token),
        personalTokenPrefixOf(token),
      ]);
      return { token, apiToken: toPersonalTokenDto(result.rows[0]) };
    },

    async revoke(userId: string, tokenId: string): Promise<boolean> {
      const uid = requireUserId(userId);
      if (!isUuid(tokenId)) {
        return false;
      }
      const result = await adminPool.query<{ readonly id?: unknown }>(DELETE_PERSONAL_TOKEN_SQL, [
        tokenId.toLowerCase(),
        uid,
      ]);
      const row = result.rows[0];
      if (row === undefined) {
        return false;
      }
      if (typeof row.id !== 'string') {
        throw unexpectedPersonalTokenRow();
      }
      return true;
    },

    async resolve(token: string): Promise<string | null> {
      if (!PERSONAL_TOKEN_PATTERN.test(token)) {
        return null;
      }
      const result = await adminPool.query<{ readonly id?: unknown; readonly user_id?: unknown }>(
        FIND_PERSONAL_TOKEN_BY_HASH_SQL,
        [hashPersonalToken(token)],
      );
      const row = result.rows[0];
      if (row === undefined) {
        return null;
      }
      if (typeof row.id !== 'string' || typeof row.user_id !== 'string') {
        throw unexpectedPersonalTokenRow();
      }
      await adminPool.query(TOUCH_PERSONAL_TOKEN_SQL, [row.id]);
      return row.user_id.toLowerCase();
    },
  };
}
