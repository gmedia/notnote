import { NotNoteError } from '@notnote/shared';
import {
  checkedId,
  dataSourcePath,
  isEmpty,
  isListOf,
  isRecord,
  propertyNameSegment,
  read,
  write,
  type SdkReadOptions,
  type SdkWriteOptions,
  type SendRequest,
} from './api-call.js';
import {
  isDatabaseProperty,
  type DatabaseProperty,
  type DatabasePropertyChange,
  type DatabasePropertyInput,
} from './property-config.js';
import {
  readDatabaseGrants,
  removeDatabaseGroupGrant,
  writeDatabaseGroupGrant,
  type AccessLevel,
  type DatabaseGrantList,
  type DatabaseGroupGrant,
} from './grants.js';

export interface Database {
  readonly id: string;
  /** The ID that the methods for properties, rows and views take. */
  readonly dataSourceId: string;
  readonly title: string;
  readonly properties: readonly DatabaseProperty[];
  /** The page that holds the database, only while it is live and the caller may read it. */
  readonly parentId?: string;
}

export interface DatabaseList {
  readonly databases: readonly Database[];
}

export interface DatabasePropertyList {
  readonly properties: readonly DatabaseProperty[];
}

export interface CreateDatabaseInput {
  readonly title: string;
  /** From 1 to 30 properties, exactly one of them with the type `title`. */
  readonly properties: readonly DatabasePropertyInput[];
  /** The page that holds the database. Without it, or with `null`, the database is at the root. */
  readonly parentId?: string | null | undefined;
}

export interface DuplicateDatabaseOptions extends SdkWriteOptions {
  /** Also copy readable rows and their page content. `true` by default on the API. */
  readonly includeRows?: boolean | undefined;
}

export interface DuplicateDatabaseResult extends Database {
  readonly copiedRows: number;
  /** Rows not copied because the caller may not see them. */
  readonly skipped: number;
}

export interface DatabasesApi {
  readonly list: (workspaceId: string, options?: SdkReadOptions) => Promise<DatabaseList>;
  readonly create: (
    workspaceId: string,
    input: CreateDatabaseInput,
    options?: SdkWriteOptions,
  ) => Promise<Database>;
  readonly get: (
    workspaceId: string,
    databaseId: string,
    options?: SdkReadOptions,
  ) => Promise<Database>;
  readonly rename: (
    workspaceId: string,
    databaseId: string,
    title: string,
    options?: SdkWriteOptions,
  ) => Promise<Database>;
  /**
   * Copies the database with its properties and, unless `includeRows` is `false`, its readable rows
   * and their page content. Never repeated automatically.
   */
  readonly duplicate: (
    workspaceId: string,
    databaseId: string,
    options?: DuplicateDatabaseOptions,
  ) => Promise<DuplicateDatabaseResult>;
  readonly addProperty: (
    workspaceId: string,
    dataSourceId: string,
    property: DatabasePropertyInput,
    options?: SdkWriteOptions,
  ) => Promise<DatabaseProperty>;
  /** Takes the names of all properties of the data source in their new order. */
  readonly reorderProperties: (
    workspaceId: string,
    dataSourceId: string,
    names: readonly string[],
    options?: SdkWriteOptions,
  ) => Promise<DatabasePropertyList>;
  /** Also renames the property in all rows and in the filters and sorts of saved views. */
  readonly renameProperty: (
    workspaceId: string,
    dataSourceId: string,
    name: string,
    newName: string,
    options?: SdkWriteOptions,
  ) => Promise<DatabaseProperty>;
  /**
   * Replaces the whole config of a property that has one. Without `removeFromRows`, the API refuses to
   * remove an option that a row uses. The config of a relation cannot be changed.
   */
  readonly updateProperty: (
    workspaceId: string,
    dataSourceId: string,
    name: string,
    change: DatabasePropertyChange,
    options?: SdkWriteOptions,
  ) => Promise<DatabaseProperty>;
  /** Deletes the property and its value in every row. The values cannot be restored. */
  readonly deleteProperty: (
    workspaceId: string,
    dataSourceId: string,
    name: string,
    options?: SdkWriteOptions,
  ) => Promise<void>;
  /** Lists the user grants and group grants of a database. */
  readonly listGrants: (
    workspaceId: string,
    databaseId: string,
    options?: SdkReadOptions,
  ) => Promise<DatabaseGrantList>;
  /** Sets the grant of a group on a database. */
  readonly setGroupGrant: (
    workspaceId: string,
    databaseId: string,
    groupId: string,
    level: AccessLevel,
    options?: SdkWriteOptions,
  ) => Promise<DatabaseGroupGrant>;
  /** Removes the grant of a group from a database. */
  readonly removeGroupGrant: (
    workspaceId: string,
    databaseId: string,
    groupId: string,
    options?: SdkWriteOptions,
  ) => Promise<void>;
}

export function createDatabasesApi(send: SendRequest): DatabasesApi {
  return {
    async list(workspaceId, options) {
      return read(
        send,
        { name: 'databases.list', path: databasesPath(workspaceId), accepts: isDatabaseList },
        options,
      );
    },
    async create(workspaceId, { title, properties, parentId }, options) {
      return write(
        send,
        {
          name: 'databases.create',
          method: 'POST',
          path: databasesPath(workspaceId),
          json: { title, properties, ...(parentId === undefined ? {} : { parentId }) },
          accepts: isDatabase,
        },
        options,
      );
    },
    async get(workspaceId, databaseId, options) {
      return read(
        send,
        {
          name: 'databases.get',
          path: `${databasesPath(workspaceId)}/${checkedId('databaseId', databaseId)}`,
          accepts: isDatabase,
        },
        options,
      );
    },
    async rename(workspaceId, databaseId, title, options) {
      return write(
        send,
        {
          name: 'databases.rename',
          method: 'PATCH',
          path: `${databasesPath(workspaceId)}/${checkedId('databaseId', databaseId)}`,
          json: { title },
          accepts: isDatabase,
        },
        options,
      );
    },
    async duplicate(workspaceId, databaseId, options) {
      if (options !== undefined && (typeof options !== 'object' || options === null)) {
        throw new NotNoteError('invalid_input', 'options must be an object');
      }
      const { includeRows, signal, timeoutMs } = options ?? {};
      if (includeRows !== undefined && typeof includeRows !== 'boolean') {
        throw new NotNoteError('invalid_input', 'includeRows must be a boolean');
      }
      const path = `${databasesPath(workspaceId)}/${checkedId('databaseId', databaseId)}/duplicate`;
      return write(
        send,
        {
          name: 'databases.duplicate',
          method: 'POST',
          path,
          json: includeRows === undefined ? {} : { includeRows },
          accepts: isDuplicateDatabaseResult,
        },
        { signal, timeoutMs },
      );
    },
    async addProperty(workspaceId, dataSourceId, { name, type, config }, options) {
      return write(
        send,
        {
          name: 'databases.addProperty',
          method: 'POST',
          path: `${dataSourcePath(workspaceId, dataSourceId)}/properties`,
          json: { name, type, ...(config !== undefined && { config }) },
          accepts: isDatabaseProperty,
        },
        options,
      );
    },
    async reorderProperties(workspaceId, dataSourceId, names, options) {
      return write(
        send,
        {
          name: 'databases.reorderProperties',
          method: 'PUT',
          path: `${dataSourcePath(workspaceId, dataSourceId)}/properties-order`,
          json: { names },
          accepts: isDatabasePropertyList,
        },
        options,
      );
    },
    async renameProperty(workspaceId, dataSourceId, name, newName, options) {
      return write(
        send,
        {
          name: 'databases.renameProperty',
          method: 'PATCH',
          path: propertyPath(workspaceId, dataSourceId, name),
          json: { name: newName },
          accepts: isDatabaseProperty,
        },
        options,
      );
    },
    async updateProperty(workspaceId, dataSourceId, name, change, options) {
      return write(
        send,
        {
          name: 'databases.updateProperty',
          method: 'PUT',
          path: `${propertyPath(workspaceId, dataSourceId, name)}/config`,
          json: { ...change },
          accepts: isDatabaseProperty,
        },
        options,
      );
    },
    async deleteProperty(workspaceId, dataSourceId, name, options) {
      return write(
        send,
        {
          name: 'databases.deleteProperty',
          method: 'DELETE',
          path: propertyPath(workspaceId, dataSourceId, name),
          accepts: isEmpty,
        },
        options,
      );
    },
    async listGrants(workspaceId, databaseId, options) {
      return readDatabaseGrants(send, workspaceId, databaseId, options);
    },
    async setGroupGrant(workspaceId, databaseId, groupId, level, options) {
      return writeDatabaseGroupGrant(send, workspaceId, databaseId, groupId, level, options);
    },
    async removeGroupGrant(workspaceId, databaseId, groupId, options) {
      return removeDatabaseGroupGrant(send, workspaceId, databaseId, groupId, options);
    },
  };
}

function databasesPath(workspaceId: string): string {
  return `/v1/workspaces/${checkedId('workspaceId', workspaceId)}/databases`;
}

function propertyPath(workspaceId: string, dataSourceId: string, name: string): string {
  return `${dataSourcePath(workspaceId, dataSourceId)}/properties/${propertyNameSegment(name)}`;
}

function isDatabasePropertyList(value: unknown): value is DatabasePropertyList {
  return isRecord(value) && isListOf(value['properties'], isDatabaseProperty);
}

function isDatabase(value: unknown): value is Database {
  return (
    isRecord(value) &&
    typeof value['id'] === 'string' &&
    typeof value['dataSourceId'] === 'string' &&
    typeof value['title'] === 'string' &&
    (value['parentId'] === undefined || typeof value['parentId'] === 'string') &&
    isDatabasePropertyList(value)
  );
}

function isDatabaseList(value: unknown): value is DatabaseList {
  return isRecord(value) && isListOf(value['databases'], isDatabase);
}

function isDuplicateDatabaseResult(value: unknown): value is DuplicateDatabaseResult {
  if (!isRecord(value)) {
    return false;
  }
  const copiedRows = value['copiedRows'];
  const skipped = value['skipped'];
  return isDatabase(value) && isNonNegativeInteger(copiedRows) && isNonNegativeInteger(skipped);
}

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}
