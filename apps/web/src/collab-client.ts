import * as Y from 'yjs';
import {
  FrameTooLargeError,
  MAX_SENT_FRAME_BYTES,
  MSG_STATE_VECTOR,
  MSG_SYNC_UPDATE,
  decodeFrame,
  encodeFrame,
  lacksChanges,
} from './collab-protocol.js';
import { FlushWait } from './collab-flush.js';
import { ReconnectBackoff, retryPaceForClose } from './collab-reconnect.js';
import type { RetryPace } from './collab-reconnect.js';
import { SocketLink, createBrowserSocket } from './collab-socket.js';
import type { WebSocketLike } from './collab-socket.js';
import { UploadProgress } from './collab-upload.js';
import { encodeVisibleState, tryApplyUpdate } from './safe-update.js';
import { NamedTimers, scheduleTimeout } from './schedule.js';
import type { Schedule } from './schedule.js';

export { MSG_STATE_VECTOR, MSG_SYNC_UPDATE, decodeFrame, encodeFrame } from './collab-protocol.js';
export type {
  WebSocketEventListener,
  WebSocketLike,
  WebSocketMessageEventLike,
  WebSocketMessageListener,
} from './collab-socket.js';
export { buildCollabUrl, resolveCollabBaseUrl } from './collab-url.js';
export const REMOTE_ORIGIN: symbol = Symbol('notnote-collab-remote-origin');

export const OPEN_TIMEOUT_MS = 15_000;
/** The server may load a long page first, and the first answer can hold the whole page. */
export const FIRST_ANSWER_TIMEOUT_MS = 30_000;
/** On a slow line a large page gets more time with each attempt, up to this limit. */
export const MAX_FIRST_ANSWER_TIMEOUT_MS = 120_000;
export const PROBE_INTERVAL_MS = 20_000;
/**
 * Longer than the database timeouts of the server (6 s): a slow save is not a dead connection.
 * Large uploads add time, see `UploadProgress`.
 */
export const PROBE_TIMEOUT_MS = 15_000;
/** Restarted by every edit, so a pause in typing costs one small question to the server. */
export const CONFIRM_AFTER_MS = 1_000;
/** A server that accepts sessions but fails soon after must not be met with quick retries. */
export const STABLE_AFTER_MS = 30_000;

/** `open`: the server accepted the session. `closed` and `error`: offline, mostly until a retry. */
export type CollabStatus = 'connecting' | 'open' | 'closed' | 'error';

export interface CollabSessionOptions {
  readonly url: string;
  readonly doc: Y.Doc;
  readonly createSocket?: (url: string) => WebSocketLike;
  readonly onStatus?: (status: CollabStatus) => void;
  /** The server refused this user. The session has ended and does not connect again. */
  readonly onAccessDenied?: () => void;
  /** The server has confirmed that it saved every edit of this session. */
  readonly onConfirmed?: () => void;
  readonly schedule?: Schedule;
  readonly random?: () => number;
}

/** What the document contained when a state vector was sent. */
interface Question {
  readonly vector: Uint8Array;
  readonly edits: number;
  /** Bytes sent on this connection before the question. */
  readonly sentBytes: number;
}

interface Connection {
  readonly link: SocketLink;
  readonly upload: UploadProgress;
  /** The newest state vector of the server, or null while it has not accepted the session. */
  serverVector: Uint8Array | null;
  /** At most one at a time, so that an answer cannot be taken for the answer to a newer one. */
  question: Question | null;
  askAgain: boolean;
}

/**
 * Keeps one document in sync with the server and connects again after every loss, until `close()`
 * or until the server denies access. Edits made while offline stay in the document; the first
 * answer of the server on the next connection shows what it lacks.
 */
export class CollabSession {
  private readonly doc: Y.Doc;
  private readonly timers: NamedTimers<'retry' | 'answer' | 'probe' | 'confirm' | 'stable'>;
  private readonly backoff: ReconnectBackoff;
  private phase: 'new' | 'running' | 'ended' = 'new';
  private status: CollabStatus = 'closed';
  private connection: Connection | null = null;
  private unansweredConnections = 0;
  /** Set while the changes that a server with this state vector lacks do not fit in one frame. */
  private tooLargeSince: Uint8Array | null = null;
  private edits = 0;
  private confirmedEdits = 0;
  private readonly flushWait: FlushWait;

  constructor(private readonly options: CollabSessionOptions) {
    this.doc = options.doc;
    const schedule = options.schedule ?? scheduleTimeout;
    this.timers = new NamedTimers(schedule);
    this.flushWait = new FlushWait(schedule);
    this.backoff = new ReconnectBackoff(options.random ?? Math.random);
  }

  /** False only when the server has confirmed that it saved every edit of this session. */
  get hasUnconfirmedEdits(): boolean {
    return this.edits > this.confirmedEdits;
  }

  get isLive(): boolean {
    return this.status === 'open';
  }

  /** Resolves to true once the server has confirmed every edit made before this call. */
  async confirmEdits(): Promise<boolean> {
    const wanted = this.edits;
    // The first answer may belong to a question that was asked before the last of these edits.
    for (let round = 0; round < 2 && this.isLive && this.confirmedEdits < wanted; round += 1) {
      await this.flush();
    }
    return this.isLive && this.confirmedEdits >= wanted;
  }

  start(): void {
    if (this.phase !== 'new') return;
    this.phase = 'running';
    this.doc.on('update', this.onDocUpdate);
    this.connect();
  }

  /** Skips the rest of a wait, for example when the browser is online again. */
  retryNow(): void {
    if (this.phase === 'running' && this.connection === null) this.connect();
  }

  flush(): Promise<void> {
    const connection = this.connection;
    if (connection === null || !connection.link.isOpen) return Promise.resolve();
    const answered = this.flushWait.start();
    // The first answer confirms nothing, so until then the question may be repeated.
    if (connection.serverVector !== null) this.askServer(connection);
    else this.send(connection, MSG_STATE_VECTOR, Y.encodeStateVector(this.doc));
    return answered;
  }

  close(): void {
    if (this.phase === 'ended') return;
    this.end();
    if (this.status !== 'error') this.setStatus('closed');
  }

  private end(): void {
    this.phase = 'ended';
    this.doc.off('update', this.onDocUpdate);
    this.timers.clear('retry');
    this.disconnect();
  }

  private connect(): void {
    this.timers.clear('retry');
    if (this.isTooLargeToSync()) {
      this.retryLater('normal');
      return;
    }
    this.setStatus('connecting');
    try {
      const socket = (this.options.createSocket ?? createBrowserSocket)(this.options.url);
      const link = new SocketLink(socket, {
        onOpen: () => this.handleOpen(),
        onFrame: (bytes) => this.handleFrame(bytes),
        onClose: (code) => this.handleClose(code),
        onError: () => this.lose('error', 'normal'),
        onInvalidMessage: () => this.lose('error', 'slow'),
      });
      this.connection = {
        link,
        upload: new UploadProgress(),
        serverVector: null,
        question: null,
        askAgain: false,
      };
      this.timers.set('answer', OPEN_TIMEOUT_MS, () => this.lose('closed', 'normal'));
    } catch {
      // The browser refuses the address itself, for example ws: on a page loaded with https:.
      this.lose('error', 'slow');
    }
  }

  private handleOpen(): void {
    const { connection } = this;
    if (connection !== null) this.askServer(connection);
  }

  private handleClose(code: number | undefined): void {
    const pace = retryPaceForClose(code);
    if (pace !== 'never') {
      this.lose('closed', pace);
      return;
    }
    this.end();
    this.setStatus('closed');
    this.options.onAccessDenied?.();
  }

  private handleFrame(bytes: Uint8Array): void {
    const { connection } = this;
    if (connection === null) return;
    // Every frame proves that the connection is alive, even if the awaited answer comes later.
    if (this.timers.has('answer')) this.awaitAnswer(connection);
    try {
      const { type, payload } = decodeFrame(bytes);
      if (type === MSG_STATE_VECTOR) this.handleServerVector(connection, payload);
      else if (!tryApplyUpdate(this.doc, payload, REMOTE_ORIGIN)) this.lose('error', 'slow');
    } catch {
      this.lose('error', 'slow');
    }
  }

  private handleServerVector(connection: Connection, vector: Uint8Array): void {
    this.timers.clear('answer');
    this.flushWait.answered();
    const { question } = connection;
    connection.question = null;
    if (question !== null) connection.upload.setAnswered(question.sentBytes);
    const isFirstAnswer = connection.serverVector === null;
    connection.serverVector = vector;
    // The server stores every update it receives, so a routine answer must not cause one. Only the
    // first always does: a state vector does not show which deletions the server lacks.
    const expected = question?.vector ?? Y.encodeStateVector(this.doc);
    if (isFirstAnswer || lacksChanges(vector, expected)) {
      this.send(connection, MSG_SYNC_UPDATE, encodeVisibleState(this.doc, vector));
      if (this.connection !== connection) return;
    } else if (question !== null) {
      this.confirmedEdits = question.edits;
      if (!this.hasUnconfirmedEdits) this.options.onConfirmed?.();
    }
    if (isFirstAnswer) {
      this.unansweredConnections = 0;
      this.timers.set('stable', STABLE_AFTER_MS, () => this.backoff.reset());
      this.setStatus('open');
    }
    this.timers.set('probe', PROBE_INTERVAL_MS, () => this.askServer(connection));
    if (this.timers.has('confirm')) return;
    // The first answer is older than the edits that were just sent in reply to it.
    if (isFirstAnswer && this.hasUnconfirmedEdits) this.askSoon(connection);
    else if (connection.askAgain) this.askServer(connection);
  }

  private askSoon(connection: Connection): void {
    this.timers.set('confirm', CONFIRM_AFTER_MS, () => this.askServer(connection));
  }

  private askServer(connection: Connection): void {
    connection.askAgain = connection.question !== null;
    if (connection.askAgain) return;
    this.timers.clear('probe', 'confirm');
    const vector = Y.encodeStateVector(this.doc);
    connection.question = {
      vector,
      edits: this.edits,
      sentBytes: connection.upload.sentBytes,
    };
    this.awaitAnswer(connection);
    this.send(connection, MSG_STATE_VECTOR, vector);
  }

  private awaitAnswer(connection: Connection, waitedMs = 0): void {
    const limitMs = this.answerLimitMs(connection);
    this.timers.set('answer', limitMs - waitedMs, () => {
      // An edit that was sent in the meantime can delay the answer too, because both share the line.
      // The time already waited still counts, so typing cannot keep a dead connection open.
      if (this.answerLimitMs(connection) > limitMs) {
        this.awaitAnswer(connection, limitMs);
        return;
      }
      if (connection.serverVector === null) this.unansweredConnections += 1;
      this.lose('closed', 'normal');
    });
  }

  private answerLimitMs({ serverVector, upload }: Connection): number {
    if (serverVector !== null) return PROBE_TIMEOUT_MS + upload.extraTimeMs;
    const firstLimitMs = FIRST_ANSWER_TIMEOUT_MS * 2 ** this.unansweredConnections;
    return Math.min(MAX_FIRST_ANSWER_TIMEOUT_MS, firstLimitMs) + upload.extraTimeMs;
  }

  private readonly onDocUpdate = (update: Uint8Array, origin: unknown): void => {
    if (origin === REMOTE_ORIGIN) return;
    this.edits += 1;
    const { connection } = this;
    if (connection?.link.isOpen !== true) return;
    this.askSoon(connection);
    this.send(connection, MSG_SYNC_UPDATE, update);
  };

  private send(connection: Connection, type: number, payload: Uint8Array): void {
    try {
      const frame = encodeFrame(type, payload);
      connection.link.send(frame);
      connection.upload.addSent(frame.byteLength);
    } catch (error) {
      if (!(error instanceof FrameTooLargeError)) {
        this.lose('error', 'normal');
        return;
      }
      const { serverVector } = connection;
      // Before the first answer nothing is lost: the reply to it contains this update.
      if (serverVector === null) return;
      this.tooLargeSince = serverVector;
      if (this.isTooLargeToSync()) this.lose('error', 'normal');
      // An update can repeat what the server knows, for example when stored content is loaded.
      else this.send(connection, MSG_SYNC_UPDATE, encodeVisibleState(this.doc, serverVector));
    }
  }

  /**
   * A new connection would fail again until the user removes some of the unsent content. This
   * check needs no server, so it may run as often as a normal retry.
   */
  private isTooLargeToSync(): boolean {
    if (this.tooLargeSince === null) return false;
    const missing = encodeVisibleState(this.doc, this.tooLargeSince);
    if (missing.byteLength + 1 > MAX_SENT_FRAME_BYTES) return true;
    this.tooLargeSince = null;
    return false;
  }

  private lose(status: 'closed' | 'error', pace: RetryPace): void {
    if (this.phase !== 'running') return;
    this.disconnect();
    this.retryLater(pace);
    this.setStatus(status);
  }

  private retryLater(pace: RetryPace): void {
    this.timers.set('retry', this.backoff.nextDelayMs(pace), () => this.connect());
  }

  private disconnect(): void {
    this.timers.clear('answer', 'probe', 'confirm', 'stable');
    this.flushWait.finish();
    this.connection?.link.dispose();
    this.connection = null;
  }

  private setStatus(status: CollabStatus): void {
    if (this.status === status) return;
    this.status = status;
    this.options.onStatus?.(status);
  }
}
