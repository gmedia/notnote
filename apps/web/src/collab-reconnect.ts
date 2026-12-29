/** `slow` is for problems that a quick retry meets again; `never` for those no retry can fix. */
export type RetryPace = 'normal' | 'slow';

const CLOSE_FRAME_TOO_LARGE = 1009;
const CLOSE_INVALID_FRAME = 4400;
const CLOSE_FORBIDDEN = 4403;
const CLOSE_TOO_MANY_SOCKETS = 4429;

const PACE_LIMITS = {
  normal: { firstMs: 1_000, maxMs: 30_000 },
  slow: { firstMs: 30_000, maxMs: 300_000 },
} as const;

/** Codes are defined in apps/collab/src/server-io.ts. A lost connection has none, or 1006. */
export function retryPaceForClose(code: number | undefined): RetryPace | 'never' {
  switch (code) {
    case CLOSE_FORBIDDEN:
      return 'never';
    // The next connection sends the same content again, so the server would refuse it again.
    case CLOSE_INVALID_FRAME:
    case CLOSE_FRAME_TOO_LARGE:
      return 'slow';
    // Works again only after another tab of this user was closed.
    case CLOSE_TOO_MANY_SOCKETS:
      return 'slow';
    // 1001, 1011, 4503 and 4511 are temporary, and the first sync resends what was not saved.
    default:
      return 'normal';
  }
}

export class ReconnectBackoff {
  private attempts = 0;

  constructor(private readonly random: () => number) {}

  /** Half of the delay is random, so clients that lost the same server do not return together. */
  nextDelayMs(pace: RetryPace): number {
    const { firstMs, maxMs } = PACE_LIMITS[pace];
    const delayMs = Math.min(maxMs, firstMs * 2 ** this.attempts);
    this.attempts += 1;
    return delayMs / 2 + (this.random() * delayMs) / 2;
  }

  reset(): void {
    this.attempts = 0;
  }
}
