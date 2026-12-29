/**
 * Bytes that need no extra time. The normal limits cover them on lines above 35 kbit/s, and typing
 * stays below this, so a dead connection without a large upload is noticed as fast as before.
 */
export const UPLOAD_ALLOWANCE_BYTES = 64 * 1024;
/**
 * 128 kbit/s, the slowest line on which the largest frame still arrives in time. A lower speed would
 * keep a dead connection open longer: at this one, 2 MiB add 2 minutes.
 */
export const SLOWEST_UPLOAD_BYTES_PER_MS = 16;

/**
 * How much of one connection's upload the server has not reached yet. The server handles frames in
 * order, so its answer to a question proves that everything sent before the question has arrived.
 * `bufferedAmount` does not show this: it leaves out what waits in the system and on the line.
 */
export class UploadProgress {
  private sent = 0;
  private answered = 0;

  get sentBytes(): number {
    return this.sent;
  }

  addSent(bytes: number): void {
    this.sent += bytes;
  }

  /** `sentBytes` is the count from the moment when the answered question was sent. */
  setAnswered(sentBytes: number): void {
    this.answered = sentBytes;
  }

  /** Time that the unanswered bytes may take in addition to the normal limit for an answer. */
  get extraTimeMs(): number {
    const unanswered = this.sent - this.answered - UPLOAD_ALLOWANCE_BYTES;
    return Math.max(0, unanswered) / SLOWEST_UPLOAD_BYTES_PER_MS;
  }
}
