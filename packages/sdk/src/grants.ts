import { NotNoteError } from '@notnote/shared';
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
  type WorkspaceReadOptions,
  type WorkspaceWriteOptions,
} from './api-call.js';

export const ACCESS_LEVELS = ['none', 'read', 'comment', 'edit', 'manage'] as const;
export type AccessLevel = (typeof ACCESS_LEVELS)[number];

export interface PageGrant {
  readonly pageId: string;
  readonly userId: string;
  readonly level: AccessLevel;
}

export interface PageGroupGrant {
  readonly pageId: string;
  readonly groupId: string;
  readonly level: AccessLevel;
}

export interface PageGrantList {
  readonly grants: readonly PageGrant[];
  /** Present when the API returns group grants; an older API leaves it out. */
  readonly groupGrants?: readonly PageGroupGrant[];
}

export interface DatabaseGrant {
  readonly databaseId: string;
  readonly userId: string;
  readonly level: AccessLevel;
}

export interface DatabaseGroupGrant {
  readonly databaseId: string;
  readonly groupId: string;
  readonly level: AccessLevel;
}

export interface DatabaseGrantList {
  readonly grants: readonly DatabaseGrant[];
  /** Present when the API returns group grants; an older API leaves it out. */
  readonly groupGrants?: readonly DatabaseGroupGrant[];
}

export function isAccessLevel(value: unknown): value is AccessLevel {
  return typeof value === 'string' && ACCESS_LEVELS.some((level) => level === value);
}

export function checkedAccessLevel(level: unknown): AccessLevel {
  if (!isAccessLevel(level)) {
    throw new NotNoteError('invalid_input', 'level must be none, read, comment, edit, or manage');
  }
  return level;
}

function isPageGrant(value: unknown): value is PageGrant {
  return (
    isRecord(value) &&
    typeof value['pageId'] === 'string' &&
    typeof value['userId'] === 'string' &&
    isAccessLevel(value['level'])
  );
}

function isPageGroupGrant(value: unknown): value is PageGroupGrant {
  return (
    isRecord(value) &&
    typeof value['pageId'] === 'string' &&
    typeof value['groupId'] === 'string' &&
    isAccessLevel(value['level'])
  );
}

function isDatabaseGrant(value: unknown): value is DatabaseGrant {
  return (
    isRecord(value) &&
    typeof value['databaseId'] === 'string' &&
    typeof value['userId'] === 'string' &&
    isAccessLevel(value['level'])
  );
}

function isDatabaseGroupGrant(value: unknown): value is DatabaseGroupGrant {
  return (
    isRecord(value) &&
    typeof value['databaseId'] === 'string' &&
    typeof value['groupId'] === 'string' &&
    isAccessLevel(value['level'])
  );
}

export function isPageGrantList(value: unknown): value is PageGrantList {
  return (
    isRecord(value) &&
    isListOf(value['grants'], isPageGrant) &&
    (value['groupGrants'] === undefined || isListOf(value['groupGrants'], isPageGroupGrant))
  );
}

export function isDatabaseGrantList(value: unknown): value is DatabaseGrantList {
  return (
    isRecord(value) &&
    isListOf(value['grants'], isDatabaseGrant) &&
    (value['groupGrants'] === undefined || isListOf(value['groupGrants'], isDatabaseGroupGrant))
  );
}

export { isDatabaseGroupGrant, isPageGroupGrant };

function pageGrantsPath(workspaceId: string, pageId: string): string {
  return `/v1/workspaces/${checkedId('workspaceId', workspaceId)}/pages/${checkedId('pageId', pageId)}/grants`;
}

function pageGroupGrantPath(workspaceId: string, pageId: string, groupId: string): string {
  return `${pageGrantsPath(workspaceId, pageId)}/group/${checkedId('groupId', groupId)}`;
}

function databaseGrantsPath(workspaceId: string, databaseId: string): string {
  return `/v1/workspaces/${checkedId('workspaceId', workspaceId)}/databases/${checkedId('databaseId', databaseId)}/grants`;
}

function databaseGroupGrantPath(workspaceId: string, databaseId: string, groupId: string): string {
  return `${databaseGrantsPath(workspaceId, databaseId)}/group/${checkedId('groupId', groupId)}`;
}

export function readPageGrants(
  send: SendRequest,
  pageId: string,
  options: WorkspaceReadOptions,
): Promise<PageGrantList> {
  return read(
    send,
    {
      name: 'pages.listGrants',
      path: pageGrantsPath(options.workspaceId, pageId),
      accepts: isPageGrantList,
    },
    options,
  );
}

export function writePageGroupGrant(
  send: SendRequest,
  pageId: string,
  groupId: string,
  level: AccessLevel,
  options: WorkspaceWriteOptions,
): Promise<PageGroupGrant> {
  return write(
    send,
    {
      name: 'pages.setGroupGrant',
      method: 'PUT',
      path: pageGroupGrantPath(options.workspaceId, pageId, groupId),
      json: { level: checkedAccessLevel(level) },
      accepts: isPageGroupGrant,
    },
    options,
  );
}

export function removePageGroupGrant(
  send: SendRequest,
  pageId: string,
  groupId: string,
  options: WorkspaceWriteOptions,
): Promise<void> {
  return write(
    send,
    {
      name: 'pages.removeGroupGrant',
      method: 'DELETE',
      path: pageGroupGrantPath(options.workspaceId, pageId, groupId),
      accepts: isEmpty,
    },
    options,
  );
}

export function readDatabaseGrants(
  send: SendRequest,
  workspaceId: string,
  databaseId: string,
  options?: SdkReadOptions,
): Promise<DatabaseGrantList> {
  return read(
    send,
    {
      name: 'databases.listGrants',
      path: databaseGrantsPath(workspaceId, databaseId),
      accepts: isDatabaseGrantList,
    },
    options,
  );
}

export function writeDatabaseGroupGrant(
  send: SendRequest,
  workspaceId: string,
  databaseId: string,
  groupId: string,
  level: AccessLevel,
  options?: SdkWriteOptions,
): Promise<DatabaseGroupGrant> {
  return write(
    send,
    {
      name: 'databases.setGroupGrant',
      method: 'PUT',
      path: databaseGroupGrantPath(workspaceId, databaseId, groupId),
      json: { level: checkedAccessLevel(level) },
      accepts: isDatabaseGroupGrant,
    },
    options,
  );
}

export function removeDatabaseGroupGrant(
  send: SendRequest,
  workspaceId: string,
  databaseId: string,
  groupId: string,
  options?: SdkWriteOptions,
): Promise<void> {
  return write(
    send,
    {
      name: 'databases.removeGroupGrant',
      method: 'DELETE',
      path: databaseGroupGrantPath(workspaceId, databaseId, groupId),
      accepts: isEmpty,
    },
    options,
  );
}
