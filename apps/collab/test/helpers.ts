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
      if (socket.readyState === WebSocket.OPEN) {
        try {
          socket.close(1000);
        } catch {
          socket.terminate();
        }
      } else if (socket.readyState !== WebSocket.CLOSED) {
        socket.terminate();
      }
      return new Promise<void>((resolve) => {
        const timer = setTimeout(() => socket.terminate(), 500);
        void closed.then(() => {
          clearTimeout(timer);
          resolve();
        });
      });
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
        sendUpdate(Y.encodeStateAsUpdate(doc, frame.payload));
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
