export const COLLAB_PROTOCOL_VERSION = 1 as const;

export interface DocumentKeyInput {
  readonly workspaceId: string;
  readonly pageId: string;
}

/** Stable object-storage key for a page snapshot. */
export function documentKey(input: DocumentKeyInput): string {
  return `workspaces/${input.workspaceId}/pages/${input.pageId}/snapshot`;
}

export {
  MAX_FRAME_BYTES,
  MSG_STATE_VECTOR,
  MSG_SYNC_UPDATE,
  decodeFrame,
  encodeFrame,
} from './protocol.js';
export type { Frame } from './protocol.js';
export { SUBJECT_PATTERN, UUID_PATTERN, parseJoinParams, resolveStubUserId } from './subject.js';
export type { JoinInfo } from './subject.js';
export type { AuthorizePort, LoadPageUpdatesPort, PersistUpdatePort } from './postgres-ports.js';
export { parseRevalidateInterval } from './revalidation.js';
export type { ScheduleRevalidation } from './revalidation.js';
export { parseLivenessInterval, trackLiveness } from './liveness.js';
export type { LivenessHandle, LivenessSocket, ScheduleLiveness } from './liveness.js';
export {
  createCollabServer,
  rawDataToUint8Array,
  runStandalone,
  startCollabServer,
} from './server.js';
export type { CollabServerHandle, CollabServerOptions } from './server.js';
