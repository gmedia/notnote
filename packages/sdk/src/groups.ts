import {
  checkedId,
  isEmpty,
  isListOf,
  isRecord,
  read,
  write,
  type SdkReadOptions,
  type SdkWriteOptions,
  type SendRequest,
} from './api-call.js';

export interface GroupMember {
  readonly userId: string;
  readonly displayName: string;
}

export interface WorkspaceGroup {
  readonly id: string;
  readonly name: string;
  readonly members: readonly GroupMember[];
}

export interface WorkspaceGroupList {
  readonly groups: readonly WorkspaceGroup[];
}

export interface GroupsApi {
  readonly list: (workspaceId: string, options?: SdkReadOptions) => Promise<WorkspaceGroupList>;
  readonly create: (
    workspaceId: string,
    name: string,
    options?: SdkWriteOptions,
  ) => Promise<WorkspaceGroup>;
  readonly rename: (
    workspaceId: string,
    groupId: string,
    name: string,
    options?: SdkWriteOptions,
  ) => Promise<WorkspaceGroup>;
  readonly remove: (
    workspaceId: string,
    groupId: string,
    options?: SdkWriteOptions,
  ) => Promise<void>;
  readonly addMember: (
    workspaceId: string,
    groupId: string,
    userId: string,
    options?: SdkWriteOptions,
  ) => Promise<void>;
  readonly removeMember: (
    workspaceId: string,
    groupId: string,
    userId: string,
    options?: SdkWriteOptions,
  ) => Promise<void>;
}

export function createGroupsApi(send: SendRequest): GroupsApi {
  return {
    async list(workspaceId, options) {
      return read(
        send,
        { name: 'groups.list', path: groupsPath(workspaceId), accepts: isWorkspaceGroupList },
        options,
      );
    },
    async create(workspaceId, name, options) {
      return write(
        send,
        {
          name: 'groups.create',
          method: 'POST',
          path: groupsPath(workspaceId),
          json: { name },
          accepts: isWorkspaceGroup,
        },
        options,
      );
    },
    async rename(workspaceId, groupId, name, options) {
      return write(
        send,
        {
          name: 'groups.rename',
          method: 'PATCH',
          path: groupPath(workspaceId, groupId),
          json: { name },
          accepts: isWorkspaceGroup,
        },
        options,
      );
    },
    async remove(workspaceId, groupId, options) {
      return write(
        send,
        {
          name: 'groups.remove',
          method: 'DELETE',
          path: groupPath(workspaceId, groupId),
          accepts: isEmpty,
        },
        options,
      );
    },
    async addMember(workspaceId, groupId, userId, options) {
      return write(
        send,
        {
          name: 'groups.addMember',
          method: 'PUT',
          path: groupMemberPath(workspaceId, groupId, userId),
          accepts: isEmpty,
        },
        options,
      );
    },
    async removeMember(workspaceId, groupId, userId, options) {
      return write(
        send,
        {
          name: 'groups.removeMember',
          method: 'DELETE',
          path: groupMemberPath(workspaceId, groupId, userId),
          accepts: isEmpty,
        },
        options,
      );
    },
  };
}

function groupsPath(workspaceId: string): string {
  return `/v1/workspaces/${checkedId('workspaceId', workspaceId)}/groups`;
}

function groupPath(workspaceId: string, groupId: string): string {
  return `${groupsPath(workspaceId)}/${checkedId('groupId', groupId)}`;
}

function groupMemberPath(workspaceId: string, groupId: string, userId: string): string {
  return `${groupPath(workspaceId, groupId)}/members/${checkedId('userId', userId)}`;
}

function isGroupMember(value: unknown): value is GroupMember {
  return (
    isRecord(value) &&
    typeof value['userId'] === 'string' &&
    typeof value['displayName'] === 'string'
  );
}

function isWorkspaceGroup(value: unknown): value is WorkspaceGroup {
  return (
    isRecord(value) &&
    typeof value['id'] === 'string' &&
    typeof value['name'] === 'string' &&
    isListOf(value['members'], isGroupMember)
  );
}

function isWorkspaceGroupList(value: unknown): value is WorkspaceGroupList {
  return isRecord(value) && isListOf(value['groups'], isWorkspaceGroup);
}
