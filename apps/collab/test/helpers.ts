import { createServer } from 'node:net';
import type { Server as NetServer, Socket } from 'node:net';
import type { Pool, PoolClient } from 'pg';
import WebSocket from 'ws';
import type { RawData } from 'ws';
import * as Y from 'yjs';
import { vi } from 'vitest';
import { MSG_STATE_VECTOR, MSG_SYNC_UPDATE, decodeFrame, encodeFrame } from '../src/protocol';
import {
  CHAIN_GRANTS_CTE_SQL,
  INSERT_DOC_UPDATE_SQL,
  MEMBERSHIP_SQL,
  PAGE_SQL,
  SELECT_DOC_UPDATES_SQL,
} from '../src/postgres-ports';
import { encodeVisibleState } from '../src/safe-update';
import { rawDataToUint8Array } from '../src/server';

export interface TestClientOptions {
  readonly port: number;
  readonly workspaceId: string;
  readonly pageId: string;
  readonly subject: string;
  readonly doc?: Y.Doc;
  readonly rawQuery?: string;
}

export interface TestClient {
  readonly socket: WebSocket;
  readonly doc: Y.Doc;
  readonly remoteOrigin: symbol;
  readonly receivedFrames: number[];
  readonly errors: unknown[];
  readonly opened: Promise<void>;
  readonly closed: Promise<number>;
  status: string;
  sentType2Count: number;
  receivedType2Count: number;
  close(): Promise<void>;
}

export function collabUrl(port: number, options: TestClientOptions): string {
  const query =
    options.rawQuery ??
    new URLSearchParams({
      workspaceId: options.workspaceId,
      pageId: options.pageId,
      subject: options.subject,
    }).toString();
  return `ws://127.0.0.1:${port}/collab?${query}`;
}

export function connectTestClient(options: TestClientOptions): TestClient {
  const doc = options.doc ?? new Y.Doc();
  const socket = new WebSocket(collabUrl(options.port, options));
  socket.binaryType = 'arraybuffer';
  const remoteOrigin = Symbol('test-remote-origin');

  let resolveOpened: () => void = () => undefined;
  let rejectOpened: (error: Error) => void = () => undefined;
  const opened = new Promise<void>((resolve, reject) => {
    resolveOpened = resolve;
    rejectOpened = reject;
  });
  void opened.catch(() => undefined);

  let resolveClosed: (code: number) => void = () => undefined;
  const closed = new Promise<number>((resolve) => {
    resolveClosed = resolve;
  });

  let closePromise: Promise<void> | null = null;

  const client: TestClient = {
    socket,
    doc,
    remoteOrigin,
    receivedFrames: [],
    errors: [],
    opened,
    closed,
    status: 'connecting',
    sentType2Count: 0,
    receivedType2Count: 0,
    close(): Promise<void> {
      if (closePromise !== null) {
        return closePromise;
      }
      if (socket.readyState === WebSocket.OPEN) {
        try {
          socket.close(1000);
        } catch {
          socket.terminate();
        }
      } else if (socket.readyState !== WebSocket.CLOSED) {
        socket.terminate();
      }
      closePromise = new Promise<void>((resolve) => {
        const timer = setTimeout(() => socket.terminate(), 500);
        void closed.then(() => {
          clearTimeout(timer);
          doc.destroy();
          resolve();
        });
      });
      return closePromise;
    },
  };

  const sendUpdate = (update: Uint8Array): void => {
    if (socket.readyState !== WebSocket.OPEN) {
      return;
    }
    client.sentType2Count += 1;
    socket.send(encodeFrame(MSG_SYNC_UPDATE, update));
  };

  doc.on('update', (update: Uint8Array, origin: unknown) => {
    if (origin !== remoteOrigin) {
      sendUpdate(update);
    }
  });

  socket.on('open', () => {
    client.status = 'open';
    socket.send(encodeFrame(MSG_STATE_VECTOR, Y.encodeStateVector(doc)));
    resolveOpened();
  });

  socket.on('message', (data: RawData) => {
    try {
      const frame = decodeFrame(rawDataToUint8Array(data));
      client.receivedFrames.push(frame.type);
      if (frame.type === MSG_SYNC_UPDATE) {
        client.receivedType2Count += 1;
        Y.applyUpdate(doc, frame.payload, remoteOrigin);
      } else if (frame.type === MSG_STATE_VECTOR) {
        sendUpdate(encodeVisibleState(doc, frame.payload));
      }
    } catch (error) {
      client.status = 'error';
      client.errors.push(error);
      socket.close(1000);
    }
  });

  socket.on('error', (error: Error) => {
    client.errors.push(error);
    rejectOpened(error);
  });

  socket.on('close', (code: number) => {
    if (client.status !== 'error') {
      client.status = 'closed';
    }
    resolveClosed(code);
  });

  return client;
}

export interface FakeDocUpdateRow {
  readonly workspaceId: string;
  readonly pageId: string;
  readonly seq: number;
  readonly update: Buffer;
}

export interface FakePoolSeed {
  readonly memberships?: readonly { readonly workspaceId: string; readonly userId: string }[];
  readonly pages?: readonly {
    readonly workspaceId: string;
    readonly id: string;
    readonly parentId?: string | null;
  }[];
  readonly grants?: readonly {
    readonly workspaceId: string;
    readonly pageId: string;
    readonly userId: string;
    readonly level: string;
  }[];
  readonly docUpdates?: FakeDocUpdateRow[];
  readonly shouldFailInsert?: () => boolean;
}

export interface FakeAppPool {
  readonly pool: Pool;
  readonly end: ReturnType<typeof vi.fn>;
  readonly docUpdates: FakeDocUpdateRow[];
  readonly domainSql: string[];
  readonly state: { domainWithoutGuc: number; releases: number };
}

const SET_CONFIG_SQL = "SELECT set_config('app.workspace_id', $1, true)";

export function createFakeAppPool(seed: FakePoolSeed = {}): FakeAppPool {
  const memberships = seed.memberships ?? [];
  const pages = seed.pages ?? [];
  const grants = seed.grants ?? [];
  const docUpdates = seed.docUpdates ?? [];
  let nextSeq = docUpdates.reduce((max, row) => Math.max(max, row.seq), 0) + 1;
  const end = vi.fn(async () => undefined);
  const domainSql: string[] = [];
  const state = { domainWithoutGuc: 0, releases: 0 };

  const pool = {
    end,
    async connect() {
      let workspaceGuc: string | null = null;
      const client = {
        async query(sql: string, params: readonly unknown[] = []): Promise<{ rows: unknown[] }> {
          if (sql === 'BEGIN') {
            workspaceGuc = null;
            return { rows: [] };
          }
          if (sql === SET_CONFIG_SQL) {
            workspaceGuc = String(params[0]).toLowerCase();
            return { rows: [{ set_config: workspaceGuc }] };
          }
          if (sql === 'COMMIT' || sql === 'ROLLBACK') {
            workspaceGuc = null;
            return { rows: [] };
          }
          domainSql.push(sql);
          if (workspaceGuc === null || params[0] !== workspaceGuc) {
            state.domainWithoutGuc += 1;
            throw new Error('Domain query without matching RLS workspace context');
          }
          const ws = workspaceGuc;
          if (sql === MEMBERSHIP_SQL) {
            const rows = memberships.filter(
              (row) => row.workspaceId === ws && row.userId === params[1],
            );
            return { rows: rows.map(() => ({ member: 1 })) };
          }
          if (sql === PAGE_SQL) {
            const rows = pages.filter((row) => row.workspaceId === ws && row.id === params[1]);
            return { rows: rows.map((row) => ({ id: row.id })) };
          }
          if (sql === CHAIN_GRANTS_CTE_SQL) {
            const byId = new Map(
              pages.filter((row) => row.workspaceId === ws).map((row) => [row.id, row]),
            );
            const chainRows: { page_id: string; depth: number; level: string | null }[] = [];
            const seen = new Set<string>();
            let current = byId.get(String(params[1]));
            let depth = 0;
            while (current !== undefined && !seen.has(current.id)) {
              seen.add(current.id);
              const grant = grants.find(
                (item) =>
                  item.workspaceId === ws &&
                  item.pageId === current?.id &&
                  item.userId === params[2],
              );
              chainRows.push({
                page_id: current.id,
                depth,
                level: grant === undefined ? null : grant.level,
              });
              depth += 1;
              current =
                current.parentId === undefined || current.parentId === null
                  ? undefined
                  : byId.get(current.parentId);
            }
            return { rows: chainRows };
          }
          if (sql === INSERT_DOC_UPDATE_SQL) {
            if (seed.shouldFailInsert?.()) {
              throw new Error('simulated doc_updates insert failure');
            }
            const bytes = params[2];
            if (!Buffer.isBuffer(bytes) || bytes.length < 1) {
              throw new Error('Expected non-empty Buffer bytea parameter');
            }
            docUpdates.push({
              workspaceId: ws,
              pageId: String(params[1]),
              seq: nextSeq,
              update: Buffer.from(bytes),
            });
            nextSeq += 1;
            return { rows: [] };
          }
          if (sql === SELECT_DOC_UPDATES_SQL) {
            const after = Number(params[2]);
            const selected = docUpdates
              .filter(
                (row) => row.workspaceId === ws && row.pageId === params[1] && row.seq > after,
              )
              .sort((a, b) => a.seq - b.seq)
              .slice(0, 1000)
              .map((row) => ({ seq: String(row.seq), update: Buffer.from(row.update) }));
            return { rows: selected };
          }
          throw new Error(`Unexpected domain SQL: ${sql}`);
        },
        release() {
          state.releases += 1;
        },
      };
      return client as unknown as PoolClient;
    },
  } as unknown as Pool;

  return { pool, end, docUpdates, domainSql, state };
}

export interface FakePostgresServerOptions {
  readonly shouldGate?: (sql: string) => boolean;
  readonly onGatedQuery?: (sql: string) => void;
}

export interface FakePostgresServer {
  readonly url: string;
  readonly port: number;
  socketCount(): number;
  releaseGates(): void;
  close(): Promise<void>;
}

interface PgFieldSpec {
  readonly name: string;
  readonly oid: number;
  readonly size: number;
}

interface PgSession {
  readonly socket: Socket;
  readonly statements: Map<string, string>;
  readonly portals: Map<string, string>;
  heldCompletion: Buffer | null;
  lastSql: string;
  startupDone: boolean;
  pending: Buffer;
}

function pgMessage(type: string, body: Uint8Array = new Uint8Array(0)): Buffer {
  const head = Buffer.alloc(5);
  head.write(type, 0, 'ascii');
  head.writeInt32BE(body.byteLength + 4, 1);
  return Buffer.concat([head, Buffer.from(body)]);
}

function pgInt32(value: number): Buffer {
  const buf = Buffer.alloc(4);
  buf.writeInt32BE(value, 0);
  return buf;
}

function pgCString(value: string): Buffer {
  return Buffer.concat([Buffer.from(value, 'utf8'), Buffer.from([0])]);
}

function pgReadyForQuery(): Buffer {
  return pgMessage('Z', Buffer.from('I'));
}

function pgRowDescription(fields: readonly PgFieldSpec[]): Buffer {
  const parts: Buffer[] = [];
  const count = Buffer.alloc(2);
  count.writeInt16BE(fields.length, 0);
  parts.push(count);
  for (const field of fields) {
    const meta = Buffer.alloc(18);
    meta.writeInt32BE(0, 0);
    meta.writeInt16BE(0, 4);
    meta.writeInt32BE(field.oid, 6);
    meta.writeInt16BE(field.size, 10);
    meta.writeInt32BE(-1, 12);
    meta.writeInt16BE(0, 16);
    parts.push(pgCString(field.name), meta);
  }
  return pgMessage('T', Buffer.concat(parts));
}

function pgDataRow(values: readonly (string | null)[]): Buffer {
  const parts: Buffer[] = [];
  const count = Buffer.alloc(2);
  count.writeInt16BE(values.length, 0);
  parts.push(count);
  for (const value of values) {
    if (value === null) {
      parts.push(pgInt32(-1));
    } else {
      const bytes = Buffer.from(value, 'utf8');
      parts.push(pgInt32(bytes.byteLength), bytes);
    }
  }
  return pgMessage('D', Buffer.concat(parts));
}

function readPgCString(buf: Buffer, start: number): { value: string; next: number } {
  const end = buf.indexOf(0, start);
  const stop = end === -1 ? buf.length : end;
  return { value: buf.toString('utf8', start, stop), next: stop + 1 };
}

const MEMBERSHIP_FIELDS: readonly PgFieldSpec[] = [{ name: '?column?', oid: 23, size: 4 }];
const PAGE_FIELDS: readonly PgFieldSpec[] = [{ name: 'id', oid: 25, size: -1 }];
const CHAIN_FIELDS: readonly PgFieldSpec[] = [
  { name: 'page_id', oid: 25, size: -1 },
  { name: 'depth', oid: 23, size: 4 },
  { name: 'level', oid: 25, size: -1 },
];
const SELECT_FIELDS: readonly PgFieldSpec[] = [{ name: 'value', oid: 25, size: -1 }];

function queryMeta(sql: string): {
  fields: readonly PgFieldSpec[];
  rows: readonly (readonly (string | null)[])[];
  tag: string;
} {
  if (sql === MEMBERSHIP_SQL) {
    return { fields: MEMBERSHIP_FIELDS, rows: [['1']], tag: 'SELECT 1' };
  }
  if (sql === PAGE_SQL) {
    return { fields: PAGE_FIELDS, rows: [['page-id']], tag: 'SELECT 1' };
  }
  if (sql === CHAIN_GRANTS_CTE_SQL) {
    return { fields: CHAIN_FIELDS, rows: [['page-id', '0', null]], tag: 'SELECT 1' };
  }
  if (sql.startsWith('INSERT')) {
    return { fields: [], rows: [], tag: 'INSERT 0 1' };
  }
  if (sql === 'COMMIT' || sql === 'ROLLBACK' || sql === 'BEGIN') {
    return { fields: [], rows: [], tag: sql };
  }
  return { fields: SELECT_FIELDS, rows: [], tag: 'SELECT 0' };
}

function queryCompletionBuffer(sql: string, includeReady: boolean): Buffer {
  const meta = queryMeta(sql);
  const parts = [...meta.rows.map((row) => pgDataRow(row)), pgMessage('C', pgCString(meta.tag))];
  if (includeReady) {
    parts.push(pgReadyForQuery());
  }
  return Buffer.concat(parts);
}

export async function startFakePostgresServer(
  options: FakePostgresServerOptions = {},
): Promise<FakePostgresServer> {
  const sessions = new Set<PgSession>();
  const server: NetServer = createServer();
  const shouldGate = options.shouldGate ?? (() => false);

  const handleMessage = (session: PgSession, type: string, body: Buffer): void => {
    const { socket } = session;
    if (type === 'X') {
      socket.end();
      return;
    }
    if (type === 'P') {
      const stmt = readPgCString(body, 0);
      const query = readPgCString(body, stmt.next);
      session.statements.set(stmt.value, query.value);
      session.lastSql = query.value;
      socket.write(pgMessage('1'));
      return;
    }
    if (type === 'B') {
      const portal = readPgCString(body, 0);
      const stmt = readPgCString(body, portal.next);
      session.portals.set(portal.value, session.statements.get(stmt.value) ?? '');
      socket.write(pgMessage('2'));
      return;
    }
    if (type === 'D') {
      const kind = body.toString('ascii', 0, 1);
      const name = readPgCString(body, 1).value;
      const sql =
        kind === 'S' ? (session.statements.get(name) ?? '') : (session.portals.get(name) ?? '');
      if (sql.startsWith('INSERT') || sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK') {
        socket.write(pgMessage('n'));
      } else {
        socket.write(pgRowDescription(queryMeta(sql).fields));
      }
      return;
    }
    if (type === 'E') {
      const portal = readPgCString(body, 0).value;
      const sql = session.portals.get(portal) || session.lastSql;
      if (shouldGate(sql)) {
        session.heldCompletion = queryCompletionBuffer(sql, true);
        options.onGatedQuery?.(sql);
      } else {
        socket.write(queryCompletionBuffer(sql, false));
      }
      return;
    }
    if (type === 'S') {
      if (session.heldCompletion === null) {
        socket.write(pgReadyForQuery());
      }
      return;
    }
    if (type === 'Q') {
      const sql = body.toString('utf8', 0, Math.max(0, body.byteLength - 1));
      if (shouldGate(sql)) {
        session.heldCompletion = queryCompletionBuffer(sql, true);
        options.onGatedQuery?.(sql);
      } else {
        socket.write(queryCompletionBuffer(sql, true));
      }
    }
  };

  server.on('connection', (socket: Socket) => {
    socket.on('error', () => undefined);
    const session: PgSession = {
      socket,
      statements: new Map(),
      portals: new Map(),
      heldCompletion: null,
      lastSql: '',
      startupDone: false,
      pending: Buffer.alloc(0),
    };
    sessions.add(session);
    socket.on('close', () => {
      sessions.delete(session);
    });
    socket.on('data', (chunk: Buffer) => {
      session.pending =
        session.pending.byteLength === 0
          ? Buffer.from(chunk)
          : Buffer.concat([session.pending, chunk]);
      for (;;) {
        if (!session.startupDone) {
          if (session.pending.byteLength < 8) {
            return;
          }
          const len = session.pending.readInt32BE(0);
          const code = session.pending.readInt32BE(4);
          if (len < 8 || len > 65536) {
            socket.destroy();
            return;
          }
          if (session.pending.byteLength < len) {
            return;
          }
          session.pending = session.pending.subarray(len);
          if (code === 80877103) {
            socket.write('N');
            continue;
          }
          if (code !== 196608) {
            socket.destroy();
            return;
          }
          session.startupDone = true;
          socket.write(
            Buffer.concat([
              pgMessage('R', pgInt32(0)),
              pgMessage('K', Buffer.concat([pgInt32(1234), pgInt32(5678)])),
              pgReadyForQuery(),
            ]),
          );
          continue;
        }
        if (session.pending.byteLength < 5) {
          return;
        }
        const msgLen = session.pending.readInt32BE(1);
        if (msgLen < 4 || msgLen > 16_777_216) {
          socket.destroy();
          return;
        }
        if (session.pending.byteLength < msgLen + 1) {
          return;
        }
        const type = session.pending.toString('ascii', 0, 1);
        const body = session.pending.subarray(5, msgLen + 1);
        session.pending = session.pending.subarray(msgLen + 1);
        handleMessage(session, type, body);
      }
    });
  });

  await new Promise<void>((resolve, reject) => {
    const onError = (error: Error): void => reject(error);
    server.once('error', onError);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', onError);
      resolve();
    });
  });

  const addr = server.address();
  if (typeof addr !== 'object' || addr === null || !('port' in addr)) {
    server.close();
    throw new Error('Fake Postgres server did not bind a TCP port');
  }
  const port = addr.port;

  const releaseGates = (): void => {
    for (const session of sessions) {
      if (session.heldCompletion !== null) {
        const completion = session.heldCompletion;
        session.heldCompletion = null;
        if (!session.socket.destroyed && session.socket.writable) {
          session.socket.write(completion);
        }
      }
    }
  };

  let closed = false;
  return {
    url: `postgres://postgres@127.0.0.1:${port}/postgres`,
    port,
    socketCount(): number {
      return sessions.size;
    },
    releaseGates,
    async close(): Promise<void> {
      if (closed) {
        return;
      }
      closed = true;
      releaseGates();
      for (const session of [...sessions]) {
        session.socket.destroy();
      }
      sessions.clear();
      await new Promise<void>((resolve) => {
        try {
          server.close(() => resolve());
        } catch {
          resolve();
        }
      });
    },
  };
}
