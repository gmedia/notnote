import WebSocket from 'ws';

export type ScheduleLiveness = (fn: () => void, intervalMs: number) => () => void;

export interface LivenessSocket {
  readonly readyState: number;
  ping(): void;
  terminate(): void;
  on(event: 'pong', cb: () => void): void;
  on(event: 'close', cb: () => void): void;
  off(event: 'pong', cb: () => void): void;
  off(event: 'close', cb: () => void): void;
}

export interface LivenessHandle {
  readonly tick: () => void;
  stop(): void;
}

interface TrackLivenessOptions {
  readonly intervalMs: number;
  readonly schedule?: ScheduleLiveness;
  readonly onTerminate?: () => void;
  readonly onDispose?: () => void;
  readonly onError?: (message: string) => void;
}

interface LivenessManagerOptions {
  readonly intervalMs: number;
  readonly scheduleLiveness?: ScheduleLiveness;
  readonly onError?: (message: string) => void;
}

interface LivenessManager {
  track(socket: LivenessSocket, onTerminate?: () => void): LivenessHandle;
  stopAll(): void;
  size(): number;
}

const DEFAULT_LIVENESS_INTERVAL_MS = 30_000;
const MIN_LIVENESS_INTERVAL_MS = 1000;
const MAX_LIVENESS_INTERVAL_MS = 300_000;

export function parseLivenessInterval(value: number | undefined): number {
  const intervalMs = value ?? DEFAULT_LIVENESS_INTERVAL_MS;
  if (
    !Number.isInteger(intervalMs) ||
    intervalMs < MIN_LIVENESS_INTERVAL_MS ||
    intervalMs > MAX_LIVENESS_INTERVAL_MS
  ) {
    throw new Error('livenessIntervalMs must be an integer between 1000 and 300000');
  }
  return intervalMs;
}

const defaultScheduleLiveness: ScheduleLiveness = (fn, intervalMs) => {
  const timer = setInterval(fn, intervalMs);
  let cancelled = false;
  return () => {
    if (cancelled) {
      return;
    }
    cancelled = true;
    clearInterval(timer);
  };
};

function formatError(error: unknown): string {
  if (error instanceof Error && error.message !== '') {
    return error.message.replace(/\s+/g, ' ').slice(0, 120);
  }
  return 'unexpected error';
}

/**
 * Tracks protocol-level ping/pong liveness from socket connection establishment (covering
 * pre-join half-open sockets as well as joined room members). `ws` handles ping/pong frames
 * at the protocol layer, so they never pass through application frame decoding or Yjs state.
 */
export function trackLiveness(
  socket: LivenessSocket,
  options: TrackLivenessOptions,
): LivenessHandle {
  const schedule = options.schedule ?? defaultScheduleLiveness;
  const logError = options.onError ?? ((message: string) => console.error(`[collab] ${message}`));
  let isAlive = true;
  let stopped = false;
  let disposeTimer: (() => void) | null = null;

  const stop = (): void => {
    if (stopped) {
      return;
    }
    stopped = true;
    socket.off('pong', onPong);
    socket.off('close', onClose);
    if (disposeTimer !== null) {
      const cancel = disposeTimer;
      disposeTimer = null;
      cancel();
    }
    options.onDispose?.();
  };

  const terminatePeer = (): void => {
    try {
      socket.terminate();
    } catch (error) {
      logError(`liveness terminate failed: ${formatError(error)}`);
    }
    stop();
    try {
      options.onTerminate?.();
    } catch (error) {
      logError(`liveness terminate cleanup failed: ${formatError(error)}`);
    }
  };

  const onPong = (): void => {
    if (!stopped) {
      isAlive = true;
    }
  };

  const onClose = (): void => {
    stop();
  };

  const tick = (): void => {
    if (stopped) {
      return;
    }
    try {
      if (socket.readyState !== WebSocket.OPEN) {
        return;
      }
      if (!isAlive) {
        terminatePeer();
        return;
      }
      isAlive = false;
      try {
        socket.ping();
      } catch (error) {
        logError(`liveness ping failed: ${formatError(error)}`);
        terminatePeer();
      }
    } catch (error) {
      logError(`liveness tick failed: ${formatError(error)}`);
    }
  };

  socket.on('pong', onPong);
  socket.on('close', onClose);
  const timerDisposer = schedule(tick, options.intervalMs);
  if (stopped) {
    timerDisposer();
  } else {
    disposeTimer = timerDisposer;
  }

  return { tick, stop };
}

export function createLivenessManager(options: LivenessManagerOptions): LivenessManager {
  const active = new Set<LivenessHandle>();
  const scheduleLiveness = options.scheduleLiveness;

  return {
    track(socket, onTerminate) {
      const handle = trackLiveness(socket, {
        intervalMs: options.intervalMs,
        ...(scheduleLiveness !== undefined ? { schedule: scheduleLiveness } : {}),
        ...(onTerminate !== undefined ? { onTerminate } : {}),
        ...(options.onError !== undefined ? { onError: options.onError } : {}),
        onDispose: () => {
          active.delete(handle);
        },
      });
      active.add(handle);
      return handle;
    },
    stopAll() {
      for (const handle of [...active]) {
        handle.stop();
      }
    },
    size() {
      return active.size;
    },
  };
}
