import {
  checkedId,
  invalidResponse,
  isListOf,
  isRecord,
  read,
  writeWithStatus,
  type ExchangeRequest,
  type SdkReadOptions,
  type SdkWriteOptions,
  type SendRequest,
} from './api-call.js';

export interface WorkspaceMember {
  readonly userId: string;
  readonly displayName: string;
  /** ISO timestamp of the time the user became a member. */
  readonly createdAt: string;
}

export interface WorkspaceMemberList {
  readonly members: readonly WorkspaceMember[];
}

export interface AddedWorkspaceMember {
  readonly member: WorkspaceMember;
  /** `false` when the user already was a member. */
  readonly added: boolean;
}

export interface MembersApi {
  readonly list: (workspaceId: string, options?: SdkReadOptions) => Promise<WorkspaceMemberList>;
  /** Adds an existing user. */
  readonly add: (
    workspaceId: string,
    userId: string,
    options?: SdkWriteOptions,
  ) => Promise<AddedWorkspaceMember>;
}

export function createMembersApi(send: SendRequest, exchange: ExchangeRequest): MembersApi {
  return {
    async list(workspaceId, options) {
      return read(
        send,
        { name: 'members.list', path: membersPath(workspaceId), accepts: isWorkspaceMemberList },
        options,
      );
    },
    async add(workspaceId, userId, options) {
      const name = 'members.add';
      const { status, value: member } = await writeWithStatus(
        exchange,
        {
          name,
          method: 'POST',
          path: membersPath(workspaceId),
          json: { userId: checkedId('userId', userId) },
          accepts: isWorkspaceMember,
        },
        options,
      );
      if (status !== 200 && status !== 201) {
        throw invalidResponse(name);
      }
      return { member, added: status === 201 };
    },
  };
}

function membersPath(workspaceId: string): string {
  return `/v1/workspaces/${checkedId('workspaceId', workspaceId)}/members`;
}

function isWorkspaceMember(value: unknown): value is WorkspaceMember {
  return (
    isRecord(value) &&
    typeof value['userId'] === 'string' &&
    typeof value['displayName'] === 'string' &&
    typeof value['createdAt'] === 'string'
  );
}

function isWorkspaceMemberList(value: unknown): value is WorkspaceMemberList {
  return isRecord(value) && isListOf(value['members'], isWorkspaceMember);
}
