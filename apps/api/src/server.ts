import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { isIPv6 } from 'node:net';
import { NotNoteError } from '@notnote/shared';
import { Pool } from 'pg';
import { parseStubSubject, resolveStubUserId } from './auth.js';
import {
  createAuthRouteHandler,
  isAuthRoutePath,
  resolveAuthOptions,
  sessionUserIdFromCookie,
} from './auth-routes.js';
import {
  PERSONAL_TOKEN_PREFIX,
  createInMemoryPersonalTokenStore,
  createPostgresPersonalTokenStore,
  parsePersonalTokenName,
  parseBearerPersonalToken,
  type PersonalTokenStore,
} from './api-tokens.js';
import { readAuthSettings, type AuthOptions, type AuthSettings } from './oidc.js';
import { parseBulkMoveBody } from './bulk-move.js';
import { limitBodyTime } from './body-time-limit.js';
import {
  BulkItemError,
  parseExportRowsQueryParams,
  parseListRowsQueryParams,
  parseRowCountBody,
  parseRowsQueryBody,
  parseViewRowsQueryParams,
  serializeDatabaseViewJson,
  serializeDatabaseViewListJson,
  toViewRowsResult,
  validateCreateDatabaseInput,
} from './database-rows.js';
import { isPlainObject, type DatabaseRowsStore } from './database-rows.js';
import { parseDuplicateDatabaseBody } from './database-duplicate.js';
import { parseDuplicateRowsBody } from './row-duplicate.js';
import { CSV_MIME_TYPE, buildCsvExport, csvContentDisposition } from './csv-export.js';
import { CSV_IMPORT_MAX_BYTES, CsvParseError, isCsvContentType } from './csv-import.js';
import { InvalidFormulaError } from './formulas.js';
import { answerCommentRoute, matchCommentRoute, type CommentRoute } from './comment-routes.js';
import { startFileCleanup } from './file-cleanup.js';
import { downloadFile, fileDetails, removeFile, uploadFile } from './file-routes.js';
import { health } from './health.js';
import { createInMemoryDatabaseRowsStore } from './in-memory-database-rows-store.js';
import {
  MAX_NOTION_PROXY_JSON_BODY_BYTES,
  parseNotionProxyBody,
  parseNotionTokenHeader,
  proxyNotionRequest,
} from './notion-proxy.js';
import { createInMemoryPageUpdatesStore } from './in-memory-page-updates-store.js';
import { createInMemoryPageVersionsStore } from './in-memory-page-versions-store.js';
import { createInMemoryWorkspacePageStore } from './in-memory-store.js';
import {
  createInMemorySyntheticImportService,
  createPostgresSyntheticImportService,
  type SyntheticImportService,
} from './import-synthetic.js';
import {
  MAX_UPDATE_JSON_BODY_BYTES,
  decodePageUpdateBase64,
  parsePageUpdateAfterSeq,
  parsePageUpdateLimit,
  parsePageUpdatePartial,
  toReplayReply,
  type PageAccessChecker,
  type PageUpdatesStore,
} from './page-updates.js';
import {
  decodePageVersionSnapshotBase64,
  parsePageVersionLimit,
  type PageVersionsStore,
} from './page-versions.js';
import { createPostgresDatabaseRowsStore } from './postgres-database-rows-store.js';
import { createPostgresPageFilesStore } from './postgres-page-files-store.js';
import { createPostgresPageUpdatesStore } from './postgres-page-updates-store.js';
import { createPostgresPageVersionsStore } from './postgres-page-versions-store.js';
import { createPostgresWorkspacePageStore } from './postgres-store.js';
import { parsePageAppearance } from './page-features.js';
import { MAX_SEARCH_TEXT_JSON_BODY_BYTES, parsePageSearchTextBody } from './page-search.js';
import {
  DEFAULT_MAX_FILE_BYTES,
  UPLOAD_LIMIT_MS,
  createPageFiles,
  type PageFiles,
} from './page-files.js';
import { assertPageUpdateAccess, isAccessLevel } from './page-grants.js';
import {
  assertDuplicateUpdatesStore,
  copyDuplicatedPageContents,
  copyDuplicatedRowContents,
  copyPageUpdates,
  parseDuplicatePageBody,
} from './page-duplicate.js';
import {
  isUuid,
  EMPTY_PAGE_PATCH_MESSAGE,
  INVALID_TITLE_MESSAGE,
  INVALID_WORKSPACE_MESSAGE,
  isValidTitle,
  isValidWorkspaceInput,
  type CreatePageInput,
  type CreateWorkspaceInput,
  type DuplicatePageResult,
  type UpdatePageInput,
  type WorkspacePageStore,
} from './repository.js';
import { createS3Storage, readS3Settings, type S3Settings } from './s3-storage.js';

const DEFAULT_HOST = '127.0.0.1';
const DEFAULT_PORT = '4000';
const MAX_PORT = 65_535;
const HEALTH_PATH = '/v1/health';
const MAX_JSON_BODY_BYTES = 1_048_576;
const DEFAULT_ADMIN_DATABASE_URL = 'postgresql://notnote:notnote@127.0.0.1:5432/notnote';
const CORS_ORIGIN_MESSAGE =
  'API_CORS_ORIGIN must be an http or https origin with no path, query, fragment, or credentials';
/** The greatest object that S3 takes in one request. */
const MAX_FILE_BYTES_LIMIT = 5 * 1_024 ** 3;
const DEFAULT_CLEANUP_SECONDS = 60;
const MAX_CLEANUP_SECONDS = 86_400;
const WORKSPACE_IDS_MESSAGE = 'API_WORKSPACE_IDS must be a comma-separated list of UUIDs';
const STOP_SIGNALS = ['SIGINT', 'SIGTERM'] as const;
const STOP_LIMIT_MS = 5_000;
const POOL_CONNECTION_TIMEOUT_MS = 5_000;
const POOL_CLOSE_GRACE_MAX_MS = 250;

const DOMAIN_STATUS: Readonly<Record<string, number>> = {
  invalid_token: 401,
  invalid_token_id: 400,
  token_not_found: 404,
  forbidden: 403,
  invalid_workspace_id: 400,
  invalid_page_id: 400,
  invalid_page_version_id: 400,
  invalid_data_source_id: 400,
  invalid_body: 400,
  invalid_json: 400,
  invalid_query: 400,
  invalid_notion_token: 400,
  invalid_notion_path: 400,
  invalid_notion_method: 400,
  notion_unreachable: 502,
  notion_timeout: 504,
  notion_response_too_large: 502,
  invalid_csv: 400,
  unsupported_media_type: 415,
  payload_too_large: 413,
  too_many_rows: 413,
  too_many_fields: 413,
  method_not_allowed: 405,
  workspace_not_found: 404,
  page_not_found: 404,
  page_version_not_found: 404,
  data_source_not_found: 404,
  invalid_parent: 400,
  duplicate_limit_exceeded: 400,
  duplicate_store_unsupported: 501,
  duplicate_content_failed: 500,
  page_cycle: 409,
  page_has_children: 409,
  workspace_slug_conflict: 409,
  group_name_conflict: 409,
  group_not_found: 404,
  user_not_provisioned: 403,
  user_not_found: 404,
  view_name_conflict: 409,
  view_not_found: 404,
  row_not_found: 404,
  property_name_conflict: 409,
  property_not_found: 404,
  property_in_use: 409,
  option_in_use: 409,
  title_property_required: 409,
  manager_required: 409,
  database_not_found: 404,
  page_not_in_trash: 409,
  row_page_not_trashable: 409,
  trash_empty_failed: 500,
  invalid_thread_id: 400,
  invalid_comment_id: 400,
  invalid_notification_id: 400,
  mention_not_allowed: 400,
  thread_not_found: 404,
  comment_not_found: 404,
  notification_not_found: 404,
  thread_resolved: 409,
  thread_limit_reached: 409,
  invalid_file_id: 400,
  file_not_found: 404,
  upload_aborted: 400,
  length_required: 411,
  file_too_large: 413,
  range_not_satisfiable: 416,
  storage_not_configured: 501,
  storage_unavailable: 503,
  oidc_not_configured: 404,
  invalid_oidc_callback: 400,
  oidc_login_failed: 502,
  oidc_unavailable: 502,
};

type RouteShape =
  | 'authTokens'
  | 'authToken'
  | 'workspaces'
  | 'workspaceDetail'
  | 'workspaceMembers'
  | 'workspaceGroups'
  | 'workspaceGroup'
  | 'groupMember'
  | 'workspaceNotionApi'
  | 'workspacePages'
  | 'workspaceBulkMovePages'
  | 'search'
  | 'pageSearchText'
  | 'pageUpdates'
  | 'pageVersions'
  | 'pageVersion'
  | 'pageDuplicate'
  | 'pageBreadcrumbs'
  | 'pageTrash'
  | 'pageRestore'
  | 'fileSettings'
  | 'pageFiles'
  | 'pageFile'
  | 'pageFileDetails'
  | 'workspaceTrash'
  | 'workspaceTrashEmpty'
  | 'favorites'
  | 'favorite'
  | 'favoritesOrder'
  | 'pageGrants'
  | 'pageGrant'
  | 'pageGroupGrant'
  | 'workspaceDatabases'
  | 'workspaceDatabase'
  | 'databaseDuplicate'
  | 'databaseGrants'
  | 'databaseGrant'
  | 'databaseGroupGrant'
  | 'dataSourceRows'
  | 'dataSourceRowsDuplicate'
  | 'dataSourceRowsCsv'
  | 'dataSourceBulkRows'
  | 'dataSourceBulkUpdate'
  | 'dataSourceBulkDelete'
  | 'dataSourceRowsQuery'
  | 'dataSourceRowsCount'
  | 'dataSourceRow'
  | 'rowDuplicate'
  | 'dataSourceProperties'
  | 'dataSourcePropertiesOrder'
  | 'dataSourceProperty'
  | 'views'
  | 'dataSourceViewsOrder'
  | 'view'
  | 'viewDuplicate'
  | 'viewRows'
  | 'viewRowsCount'
  | 'comments'
  | 'import-synthetic'
  | 'page';

interface MatchedRoute {
  readonly shape: RouteShape;
  readonly param?: string;
  readonly secondParam?: string;
  readonly thirdParam?: string;
  readonly comments?: CommentRoute;
  readonly allow: string;
  readonly methods: readonly string[];
}

export type Environment = Readonly<Record<string, string | undefined>>;

export type StopSignal = (typeof STOP_SIGNALS)[number];

export interface ServerSettings {
  readonly host: string;
  readonly port: number;
  readonly corsOrigin?: string;
}

export interface FileSettings {
  /** Undefined when this server has no file storage. */
  readonly storage: S3Settings | undefined;
  readonly maxBytes: number;
  readonly cleanupSeconds: number;
}

export interface ApiServerOptions {
  readonly corsOrigin?: string;
  readonly store?: WorkspacePageStore;
  readonly pageUpdatesStore?: PageUpdatesStore;
  readonly pageVersionsStore?: PageVersionsStore;
  readonly databaseRowsStore?: DatabaseRowsStore;
  readonly syntheticImportService?: SyntheticImportService;
  /** Overrides the global fetch used by the Notion API proxy. For tests. */
  readonly notionFetch?: typeof fetch;
  /** Overrides the 20-second Notion API proxy timeout. For tests. */
  readonly notionTimeoutMs?: number;
  /** Without it the server has no file storage and says so. */
  readonly files?: PageFiles;
  /** OIDC and signed-session settings. Without it the server uses the stub bearer only. */
  readonly auth?: AuthOptions;
  readonly personalTokenStore?: PersonalTokenStore;
  readonly onError?: (error: unknown) => void;
}

export interface SignalSource {
  on(signal: StopSignal, listener: () => void): unknown;
  off(signal: StopSignal, listener: () => void): unknown;
}

export interface Output {
  write(text: string): unknown;
}

export interface RunServerOptions {
  readonly env: Environment;
  readonly signals: SignalSource;
  readonly stdout: Output;
  readonly stderr: Output;
  readonly stopLimitMs?: number;
  readonly store?: WorkspacePageStore;
  readonly pageUpdatesStore?: PageUpdatesStore;
  readonly pageVersionsStore?: PageVersionsStore;
  readonly databaseRowsStore?: DatabaseRowsStore;
  readonly syntheticImportService?: SyntheticImportService;
  readonly personalTokenStore?: PersonalTokenStore;
  readonly createPool?: (config: {
    readonly connectionString: string;
    readonly connectionTimeoutMillis: number;
  }) => Pool;
}

export function readSettings(env: Environment): ServerSettings {
  const host = env['API_HOST'] || DEFAULT_HOST;
  const portText = env['API_PORT'] || DEFAULT_PORT;
  const port = Number(portText);

  if (!/^[0-9]+$/.test(portText) || port > MAX_PORT) {
    throw new NotNoteError('invalid_port', `API_PORT must be a whole number from 0 to ${MAX_PORT}`);
  }

  const corsOrigin = readCorsOrigin(env['API_CORS_ORIGIN']);
  return {
    host,
    port,
    ...(corsOrigin === undefined ? {} : { corsOrigin }),
  };
}

function readWholeNumber(env: Environment, name: string, fallback: number, max: number): number {
  const text = env[name]?.trim() || String(fallback);
  const value = Number(text);
  if (/^[0-9]{1,15}$/.test(text) && value >= 1 && value <= max) return value;
  throw new NotNoteError(
    'invalid_file_settings',
    `${name} must be a whole number from 1 to ${max}`,
  );
}

export function readFileSettings(env: Environment): FileSettings {
  return {
    storage: readS3Settings(env),
    maxBytes: readWholeNumber(
      env,
      'API_MAX_FILE_BYTES',
      DEFAULT_MAX_FILE_BYTES,
      MAX_FILE_BYTES_LIMIT,
    ),
    cleanupSeconds: readWholeNumber(
      env,
      'API_FILE_CLEANUP_SECONDS',
      DEFAULT_CLEANUP_SECONDS,
      MAX_CLEANUP_SECONDS,
    ),
  };
}

export function readWorkspaceIds(env: Environment): readonly string[] {
  const raw = env['API_WORKSPACE_IDS'];
  if (raw === undefined || raw.trim() === '') {
    return [];
  }
  const ids = new Set<string>();
  for (const part of raw.split(',')) {
    const trimmed = part.trim();
    if (!isUuid(trimmed)) {
      throw new NotNoteError('invalid_workspace_ids', WORKSPACE_IDS_MESSAGE);
    }
    ids.add(trimmed.toLowerCase());
  }
  return [...ids];
}

function readCorsOrigin(raw: string | undefined): string | undefined {
  if (raw === undefined || raw === '') {
    return undefined;
  }

  if (/\s/.test(raw)) {
    throw new NotNoteError('invalid_cors_origin', CORS_ORIGIN_MESSAGE);
  }

  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new NotNoteError('invalid_cors_origin', CORS_ORIGIN_MESSAGE);
  }

  if (
    (url.protocol !== 'http:' && url.protocol !== 'https:') ||
    url.username !== '' ||
    url.password !== '' ||
    url.pathname !== '/' ||
    url.search !== '' ||
    url.hash !== '' ||
    url.origin === 'null'
  ) {
    throw new NotNoteError('invalid_cors_origin', CORS_ORIGIN_MESSAGE);
  }

  return url.origin;
}

function matchRoute(pathname: string): MatchedRoute | null {
  if (pathname === '/v1/auth/tokens') {
    return { shape: 'authTokens', allow: 'GET, POST', methods: ['GET', 'POST'] };
  }
  const authTokenMatch = /^\/v1\/auth\/tokens\/([^/]+)$/.exec(pathname);
  if (authTokenMatch?.[1] !== undefined) {
    return {
      shape: 'authToken',
      param: authTokenMatch[1],
      allow: 'DELETE',
      methods: ['DELETE'],
    };
  }
  if (/^\/v1\/workspaces$/.test(pathname)) {
    return { shape: 'workspaces', allow: 'GET, POST', methods: ['GET', 'POST'] };
  }
  const workspaceMatch = /^\/v1\/workspaces\/([^/]+)$/.exec(pathname);
  if (workspaceMatch?.[1] !== undefined) {
    return {
      shape: 'workspaceDetail',
      param: workspaceMatch[1],
      allow: 'GET, PATCH',
      methods: ['GET', 'PATCH'],
    };
  }
  const membersMatch = /^\/v1\/workspaces\/([^/]+)\/members$/.exec(pathname);
  if (membersMatch?.[1] !== undefined) {
    return {
      shape: 'workspaceMembers',
      param: membersMatch[1],
      allow: 'GET, POST',
      methods: ['GET', 'POST'],
    };
  }
  const groupsMatch = /^\/v1\/workspaces\/([^/]+)\/groups$/.exec(pathname);
  if (groupsMatch?.[1] !== undefined) {
    return {
      shape: 'workspaceGroups',
      param: groupsMatch[1],
      allow: 'GET, POST',
      methods: ['GET', 'POST'],
    };
  }
  const groupMemberMatch = /^\/v1\/workspaces\/([^/]+)\/groups\/([^/]+)\/members\/([^/]+)$/.exec(
    pathname,
  );
  if (groupMemberMatch !== null) {
    const [, w, g, u] = groupMemberMatch;
    if (w !== undefined && g !== undefined && u !== undefined)
      return {
        shape: 'groupMember',
        param: w,
        secondParam: g,
        thirdParam: u,
        allow: 'PUT, DELETE',
        methods: ['PUT', 'DELETE'],
      };
  }
  const groupMatch = /^\/v1\/workspaces\/([^/]+)\/groups\/([^/]+)$/.exec(pathname);
  if (groupMatch !== null) {
    const [, w, g] = groupMatch;
    if (w !== undefined && g !== undefined)
      return {
        shape: 'workspaceGroup',
        param: w,
        secondParam: g,
        allow: 'PATCH, DELETE',
        methods: ['PATCH', 'DELETE'],
      };
  }
  const notionApiMatch = /^\/v1\/workspaces\/([^/]+)\/notion-api$/.exec(pathname);
  if (notionApiMatch?.[1] !== undefined) {
    return {
      shape: 'workspaceNotionApi',
      param: notionApiMatch[1],
      allow: 'POST',
      methods: ['POST'],
    };
  }
  const bulkMovePagesMatch = /^\/v1\/workspaces\/([^/]+)\/pages\/bulk-move$/.exec(pathname);
  if (bulkMovePagesMatch?.[1] !== undefined) {
    return {
      shape: 'workspaceBulkMovePages',
      param: bulkMovePagesMatch[1],
      allow: 'POST',
      methods: ['POST'],
    };
  }
  const pagesMatch = /^\/v1\/workspaces\/([^/]+)\/pages$/.exec(pathname);
  if (pagesMatch?.[1] !== undefined) {
    return {
      shape: 'workspacePages',
      param: pagesMatch[1],
      allow: 'GET, POST',
      methods: ['GET', 'POST'],
    };
  }
  const searchMatch = /^\/v1\/workspaces\/([^/]+)\/search$/.exec(pathname);
  if (searchMatch?.[1] !== undefined) {
    return {
      shape: 'search',
      param: searchMatch[1],
      allow: 'GET',
      methods: ['GET'],
    };
  }
  const pageSearchTextMatch = /^\/v1\/workspaces\/([^/]+)\/pages\/([^/]+)\/search-text$/.exec(
    pathname,
  );
  if (pageSearchTextMatch !== null) {
    const [, w, p] = pageSearchTextMatch;
    if (w !== undefined && p !== undefined) {
      return {
        shape: 'pageSearchText',
        param: w,
        secondParam: p,
        allow: 'PUT',
        methods: ['PUT'],
      };
    }
  }
  const pageVersionsMatch = /^\/v1\/workspaces\/([^/]+)\/pages\/([^/]+)\/versions$/.exec(pathname);
  if (pageVersionsMatch !== null) {
    const workspaceParam = pageVersionsMatch[1];
    const pageParam = pageVersionsMatch[2];
    if (workspaceParam !== undefined && pageParam !== undefined) {
      return {
        shape: 'pageVersions',
        param: workspaceParam,
        secondParam: pageParam,
        allow: 'GET, POST',
        methods: ['GET', 'POST'],
      };
    }
  }
  const pageVersionMatch = /^\/v1\/workspaces\/([^/]+)\/pages\/([^/]+)\/versions\/([^/]+)$/.exec(
    pathname,
  );
  if (pageVersionMatch !== null) {
    const workspaceParam = pageVersionMatch[1];
    const pageParam = pageVersionMatch[2];
    const versionParam = pageVersionMatch[3];
    if (workspaceParam !== undefined && pageParam !== undefined && versionParam !== undefined) {
      return {
        shape: 'pageVersion',
        param: workspaceParam,
        secondParam: pageParam,
        thirdParam: versionParam,
        allow: 'GET',
        methods: ['GET'],
      };
    }
  }
  const pageUpdatesMatch = /^\/v1\/workspaces\/([^/]+)\/pages\/([^/]+)\/updates$/.exec(pathname);
  if (pageUpdatesMatch !== null) {
    const workspaceParam = pageUpdatesMatch[1];
    const pageParam = pageUpdatesMatch[2];
    if (workspaceParam !== undefined && pageParam !== undefined) {
      return {
        shape: 'pageUpdates',
        param: workspaceParam,
        secondParam: pageParam,
        allow: 'GET, POST',
        methods: ['GET', 'POST'],
      };
    }
  }
  const pageDuplicateMatch = /^\/v1\/workspaces\/([^/]+)\/pages\/([^/]+)\/duplicate$/.exec(
    pathname,
  );
  if (pageDuplicateMatch !== null) {
    const [, w, p] = pageDuplicateMatch;
    if (w !== undefined && p !== undefined) {
      return {
        shape: 'pageDuplicate',
        param: w,
        secondParam: p,
        allow: 'POST',
        methods: ['POST'],
      };
    }
  }
  const pageBreadcrumbsMatch = /^\/v1\/workspaces\/([^/]+)\/pages\/([^/]+)\/breadcrumbs$/.exec(
    pathname,
  );
  if (pageBreadcrumbsMatch !== null) {
    const [, w, p] = pageBreadcrumbsMatch;
    if (w !== undefined && p !== undefined) {
      return {
        shape: 'pageBreadcrumbs',
        param: w,
        secondParam: p,
        allow: 'GET',
        methods: ['GET'],
      };
    }
  }
  if (pathname === '/v1/file-settings') {
    return { shape: 'fileSettings', allow: 'GET', methods: ['GET'] };
  }
  const filesMatch = /^\/v1\/workspaces\/([^/]+)\/pages\/([^/]+)\/files(?:\/([^/]+))?$/.exec(
    pathname,
  );
  if (filesMatch?.[1] !== undefined && filesMatch[2] !== undefined) {
    const page = { param: filesMatch[1], secondParam: filesMatch[2] };
    if (filesMatch[3] === undefined)
      return { shape: 'pageFiles', ...page, allow: 'POST', methods: ['POST'] };
    return {
      shape: 'pageFile',
      ...page,
      thirdParam: filesMatch[3],
      allow: 'GET, DELETE',
      methods: ['GET', 'DELETE'],
    };
  }
  const detailsMatch = /^\/v1\/workspaces\/([^/]+)\/pages\/([^/]+)\/files\/([^/]+)\/details$/.exec(
    pathname,
  );
  if (detailsMatch?.[1] !== undefined) {
    const [, param, secondParam = '', thirdParam = ''] = detailsMatch;
    return {
      shape: 'pageFileDetails',
      param,
      secondParam,
      thirdParam,
      allow: 'GET',
      methods: ['GET'],
    };
  }
  const pageGrantsMatch = /^\/v1\/workspaces\/([^/]+)\/pages\/([^/]+)\/grants$/.exec(pathname);
  if (pageGrantsMatch !== null) {
    const [, w, p] = pageGrantsMatch;
    if (w !== undefined && p !== undefined)
      return {
        shape: 'pageGrants',
        param: w,
        secondParam: p,
        allow: 'GET',
        methods: ['GET'],
      };
  }
  const pageGroupGrantMatch =
    /^\/v1\/workspaces\/([^/]+)\/pages\/([^/]+)\/grants\/group\/([^/]+)$/.exec(pathname);
  if (pageGroupGrantMatch !== null) {
    const [, w, p, g] = pageGroupGrantMatch;
    if (w !== undefined && p !== undefined && g !== undefined)
      return {
        shape: 'pageGroupGrant',
        param: w,
        secondParam: p,
        thirdParam: g,
        allow: 'PUT, DELETE',
        methods: ['PUT', 'DELETE'],
      };
  }
  const gm = /^\/v1\/workspaces\/([^/]+)\/pages\/([^/]+)\/grants\/([^/]+)$/.exec(pathname);
  if (gm !== null) {
    const [, w, p, u] = gm;
    if (w !== undefined && p !== undefined && u !== undefined)
      return {
        shape: 'pageGrant',
        param: w,
        secondParam: p,
        thirdParam: u,
        allow: 'PUT, DELETE',
        methods: ['PUT', 'DELETE'],
      };
  }
  const dbm = /^\/v1\/workspaces\/([^/]+)\/databases$/.exec(pathname);
  if (dbm?.[1] !== undefined)
    return {
      shape: 'workspaceDatabases',
      param: dbm[1],
      allow: 'GET, POST',
      methods: ['GET', 'POST'],
    };
  const dbDuplicateMatch = /^\/v1\/workspaces\/([^/]+)\/databases\/([^/]+)\/duplicate$/.exec(
    pathname,
  );
  if (dbDuplicateMatch !== null) {
    const [, w, db] = dbDuplicateMatch;
    if (w !== undefined && db !== undefined)
      return {
        shape: 'databaseDuplicate',
        param: w,
        secondParam: db,
        allow: 'POST',
        methods: ['POST'],
      };
  }
  const dbItem = /^\/v1\/workspaces\/([^/]+)\/databases\/([^/]+)$/.exec(pathname);
  if (dbItem !== null) {
    const [, w, d] = dbItem;
    if (w !== undefined && d !== undefined)
      return {
        shape: 'workspaceDatabase',
        param: w,
        secondParam: d,
        allow: 'GET, PATCH',
        methods: ['GET', 'PATCH'],
      };
  }
  const dbGrantsMatch = /^\/v1\/workspaces\/([^/]+)\/databases\/([^/]+)\/grants$/.exec(pathname);
  if (dbGrantsMatch !== null) {
    const [, w, db] = dbGrantsMatch;
    if (w !== undefined && db !== undefined)
      return {
        shape: 'databaseGrants',
        param: w,
        secondParam: db,
        allow: 'GET',
        methods: ['GET'],
      };
  }
  const dbGroupGrantMatch =
    /^\/v1\/workspaces\/([^/]+)\/databases\/([^/]+)\/grants\/group\/([^/]+)$/.exec(pathname);
  if (dbGroupGrantMatch !== null) {
    const [, w, db, g] = dbGroupGrantMatch;
    if (w !== undefined && db !== undefined && g !== undefined)
      return {
        shape: 'databaseGroupGrant',
        param: w,
        secondParam: db,
        thirdParam: g,
        allow: 'PUT, DELETE',
        methods: ['PUT', 'DELETE'],
      };
  }
  const dbGrantMatch = /^\/v1\/workspaces\/([^/]+)\/databases\/([^/]+)\/grants\/([^/]+)$/.exec(
    pathname,
  );
  if (dbGrantMatch !== null) {
    const [, w, db, u] = dbGrantMatch;
    if (w !== undefined && db !== undefined && u !== undefined)
      return {
        shape: 'databaseGrant',
        param: w,
        secondParam: db,
        thirdParam: u,
        allow: 'PUT, DELETE',
        methods: ['PUT', 'DELETE'],
      };
  }
  const bulkRowsMatch = /^\/v1\/workspaces\/([^/]+)\/data-sources\/([^/]+)\/bulk-rows$/.exec(
    pathname,
  );
  if (bulkRowsMatch !== null) {
    const [, w, ds] = bulkRowsMatch;
    if (w !== undefined && ds !== undefined)
      return {
        shape: 'dataSourceBulkRows',
        param: w,
        secondParam: ds,
        allow: 'POST',
        methods: ['POST'],
      };
  }
  const bulkChangeMatch =
    /^\/v1\/workspaces\/([^/]+)\/data-sources\/([^/]+)\/bulk-rows\/(update|delete)$/.exec(pathname);
  if (bulkChangeMatch !== null) {
    const [, w, ds, change] = bulkChangeMatch;
    if (w !== undefined && ds !== undefined)
      return {
        shape: change === 'update' ? 'dataSourceBulkUpdate' : 'dataSourceBulkDelete',
        param: w,
        secondParam: ds,
        allow: 'POST',
        methods: ['POST'],
      };
  }
  // Exact literal CSV route, before the row collection and parameterized row routes.
  const rowsCsvMatch = /^\/v1\/workspaces\/([^/]+)\/data-sources\/([^/]+)\/rows\.csv$/.exec(
    pathname,
  );
  if (rowsCsvMatch !== null) {
    const [, w, ds] = rowsCsvMatch;
    if (w !== undefined && ds !== undefined)
      return {
        shape: 'dataSourceRowsCsv',
        param: w,
        secondParam: ds,
        allow: 'GET, POST',
        methods: ['GET', 'POST'],
      };
  }
  const rsm = /^\/v1\/workspaces\/([^/]+)\/data-sources\/([^/]+)\/rows$/.exec(pathname);
  if (rsm?.[1] !== undefined && rsm[2] !== undefined) {
    return {
      shape: 'dataSourceRows',
      param: rsm[1],
      secondParam: rsm[2],
      allow: 'GET, POST',
      methods: ['GET', 'POST'],
    };
  }
  // Before the route of a single row, so `query` and `count` are never read as a row ID.
  const rowsQueryMatch = /^\/v1\/workspaces\/([^/]+)\/data-sources\/([^/]+)\/rows\/query$/.exec(
    pathname,
  );
  if (rowsQueryMatch !== null) {
    const [, w, ds] = rowsQueryMatch;
    if (w !== undefined && ds !== undefined)
      return {
        shape: 'dataSourceRowsQuery',
        param: w,
        secondParam: ds,
        allow: 'POST',
        methods: ['POST'],
      };
  }
  const rowsCountMatch = /^\/v1\/workspaces\/([^/]+)\/data-sources\/([^/]+)\/rows\/count$/.exec(
    pathname,
  );
  if (rowsCountMatch !== null) {
    const [, w, ds] = rowsCountMatch;
    if (w !== undefined && ds !== undefined)
      return {
        shape: 'dataSourceRowsCount',
        param: w,
        secondParam: ds,
        allow: 'POST',
        methods: ['POST'],
      };
  }
  const rowsDuplicateMatch =
    /^\/v1\/workspaces\/([^/]+)\/data-sources\/([^/]+)\/rows\/duplicate$/.exec(pathname);
  if (rowsDuplicateMatch !== null) {
    const [, w, ds] = rowsDuplicateMatch;
    if (w !== undefined && ds !== undefined)
      return {
        shape: 'dataSourceRowsDuplicate',
        param: w,
        secondParam: ds,
        allow: 'POST',
        methods: ['POST'],
      };
  }
  const rsmItem = /^\/v1\/workspaces\/([^/]+)\/data-sources\/([^/]+)\/rows\/([^/]+)$/.exec(
    pathname,
  );
  if (rsmItem !== null) {
    const [, w, ds, r] = rsmItem;
    if (w !== undefined && ds !== undefined && r !== undefined)
      return {
        shape: 'dataSourceRow',
        param: w,
        secondParam: ds,
        thirdParam: r,
        allow: 'GET, PATCH, DELETE',
        methods: ['GET', 'PATCH', 'DELETE'],
      };
  }
  const rowDuplicateMatch =
    /^\/v1\/workspaces\/([^/]+)\/data-sources\/([^/]+)\/rows\/([^/]+)\/duplicate$/.exec(pathname);
  if (rowDuplicateMatch !== null) {
    const [, w, ds, r] = rowDuplicateMatch;
    if (w !== undefined && ds !== undefined && r !== undefined)
      return {
        shape: 'rowDuplicate',
        param: w,
        secondParam: ds,
        thirdParam: r,
        allow: 'POST',
        methods: ['POST'],
      };
  }
  const viewsMatch = /^\/v1\/workspaces\/([^/]+)\/data-sources\/([^/]+)\/views$/.exec(pathname);
  if (viewsMatch !== null) {
    const [, w, ds] = viewsMatch;
    if (w !== undefined && ds !== undefined)
      return {
        shape: 'views',
        param: w,
        secondParam: ds,
        allow: 'GET, POST',
        methods: ['GET', 'POST'],
      };
  }
  const viewsOrderMatch = /^\/v1\/workspaces\/([^/]+)\/data-sources\/([^/]+)\/views-order$/.exec(
    pathname,
  );
  if (viewsOrderMatch !== null) {
    const [, w, ds] = viewsOrderMatch;
    if (w !== undefined && ds !== undefined)
      return {
        shape: 'dataSourceViewsOrder',
        param: w,
        secondParam: ds,
        allow: 'PUT',
        methods: ['PUT'],
      };
  }
  const viewDuplicateMatch =
    /^\/v1\/workspaces\/([^/]+)\/data-sources\/([^/]+)\/views\/([^/]+)\/duplicate$/.exec(pathname);
  if (viewDuplicateMatch !== null) {
    const [, w, ds, v] = viewDuplicateMatch;
    if (w !== undefined && ds !== undefined && v !== undefined)
      return {
        shape: 'viewDuplicate',
        param: w,
        secondParam: ds,
        thirdParam: v,
        allow: 'POST',
        methods: ['POST'],
      };
  }
  const viewRowsMatch =
    /^\/v1\/workspaces\/([^/]+)\/data-sources\/([^/]+)\/views\/([^/]+)\/rows$/.exec(pathname);
  if (viewRowsMatch !== null) {
    const [, w, ds, v] = viewRowsMatch;
    if (w !== undefined && ds !== undefined && v !== undefined)
      return {
        shape: 'viewRows',
        param: w,
        secondParam: ds,
        thirdParam: v,
        allow: 'GET',
        methods: ['GET'],
      };
  }
  const viewRowsCountMatch =
    /^\/v1\/workspaces\/([^/]+)\/data-sources\/([^/]+)\/views\/([^/]+)\/rows\/count$/.exec(
      pathname,
    );
  if (viewRowsCountMatch !== null) {
    const [, w, ds, v] = viewRowsCountMatch;
    if (w !== undefined && ds !== undefined && v !== undefined)
      return {
        shape: 'viewRowsCount',
        param: w,
        secondParam: ds,
        thirdParam: v,
        allow: 'GET',
        methods: ['GET'],
      };
  }
  const viewMatch = /^\/v1\/workspaces\/([^/]+)\/data-sources\/([^/]+)\/views\/([^/]+)$/.exec(
    pathname,
  );
  if (viewMatch !== null) {
    const [, w, ds, v] = viewMatch;
    if (w !== undefined && ds !== undefined && v !== undefined)
      return {
        shape: 'view',
        param: w,
        secondParam: ds,
        thirdParam: v,
        allow: 'GET, PUT, DELETE',
        methods: ['GET', 'PUT', 'DELETE'],
      };
  }
  const propsMatch = /^\/v1\/workspaces\/([^/]+)\/data-sources\/([^/]+)\/properties$/.exec(
    pathname,
  );
  if (propsMatch !== null) {
    const [, w, ds] = propsMatch;
    if (w !== undefined && ds !== undefined)
      return {
        shape: 'dataSourceProperties',
        param: w,
        secondParam: ds,
        allow: 'GET, POST',
        methods: ['GET', 'POST'],
      };
  }
  const propsOrderMatch =
    /^\/v1\/workspaces\/([^/]+)\/data-sources\/([^/]+)\/properties-order$/.exec(pathname);
  if (propsOrderMatch !== null) {
    const [, w, ds] = propsOrderMatch;
    if (w !== undefined && ds !== undefined)
      return {
        shape: 'dataSourcePropertiesOrder',
        param: w,
        secondParam: ds,
        allow: 'PUT',
        methods: ['PUT'],
      };
  }
  const configMatch =
    /^\/v1\/workspaces\/([^/]+)\/data-sources\/([^/]+)\/properties\/([^/]+)\/config$/.exec(
      pathname,
    );
  if (configMatch !== null) {
    const [, w, ds, name] = configMatch;
    if (w !== undefined && ds !== undefined && name !== undefined)
      return {
        shape: 'dataSourceProperty',
        param: w,
        secondParam: ds,
        thirdParam: name,
        allow: 'PUT',
        methods: ['PUT'],
      };
  }
  const propMatch = /^\/v1\/workspaces\/([^/]+)\/data-sources\/([^/]+)\/properties\/([^/]+)$/.exec(
    pathname,
  );
  if (propMatch !== null) {
    const [, w, ds, name] = propMatch;
    if (w !== undefined && ds !== undefined && name !== undefined)
      return {
        shape: 'dataSourceProperty',
        param: w,
        secondParam: ds,
        thirdParam: name,
        allow: 'PATCH, DELETE',
        methods: ['PATCH', 'DELETE'],
      };
  }
  const importMatch = /^\/v1\/workspaces\/([^/]+)\/imports\/synthetic$/.exec(pathname);
  if (importMatch?.[1] !== undefined) {
    return {
      shape: 'import-synthetic',
      param: importMatch[1],
      allow: 'POST',
      methods: ['POST'],
    };
  }
  const trashMatch = /^\/v1\/workspaces\/([^/]+)\/trash$/.exec(pathname);
  if (trashMatch?.[1] !== undefined) {
    return { shape: 'workspaceTrash', param: trashMatch[1], allow: 'GET', methods: ['GET'] };
  }
  const emptyTrashMatch = /^\/v1\/workspaces\/([^/]+)\/trash\/empty$/.exec(pathname);
  if (emptyTrashMatch?.[1] !== undefined) {
    return {
      shape: 'workspaceTrashEmpty',
      param: emptyTrashMatch[1],
      allow: 'POST',
      methods: ['POST'],
    };
  }
  const favoritesMatch = /^\/v1\/workspaces\/([^/]+)\/favorites$/.exec(pathname);
  if (favoritesMatch?.[1] !== undefined) {
    return { shape: 'favorites', param: favoritesMatch[1], allow: 'GET', methods: ['GET'] };
  }
  const favoritesOrderMatch = /^\/v1\/workspaces\/([^/]+)\/favorites-order$/.exec(pathname);
  if (favoritesOrderMatch?.[1] !== undefined) {
    return {
      shape: 'favoritesOrder',
      param: favoritesOrderMatch[1],
      allow: 'PUT',
      methods: ['PUT'],
    };
  }
  const favoriteMatch = /^\/v1\/workspaces\/([^/]+)\/favorites\/([^/]+)$/.exec(pathname);
  if (favoriteMatch?.[1] !== undefined && favoriteMatch[2] !== undefined) {
    return {
      shape: 'favorite',
      param: favoriteMatch[1],
      secondParam: favoriteMatch[2],
      allow: 'PUT, DELETE',
      methods: ['PUT', 'DELETE'],
    };
  }
  const pageTrashMatch = /^\/v1\/pages\/([^/]+)\/trash$/.exec(pathname);
  if (pageTrashMatch?.[1] !== undefined) {
    return { shape: 'pageTrash', param: pageTrashMatch[1], allow: 'POST', methods: ['POST'] };
  }
  const pageRestoreMatch = /^\/v1\/pages\/([^/]+)\/restore$/.exec(pathname);
  if (pageRestoreMatch?.[1] !== undefined) {
    return { shape: 'pageRestore', param: pageRestoreMatch[1], allow: 'POST', methods: ['POST'] };
  }
  const pageMatch = /^\/v1\/pages\/([^/]+)$/.exec(pathname);
  if (pageMatch?.[1] !== undefined) {
    return {
      shape: 'page',
      param: pageMatch[1],
      allow: 'PATCH, DELETE',
      methods: ['PATCH', 'DELETE'],
    };
  }
  const comments = matchCommentRoute(pathname);
  if (comments !== null) {
    const { methods } = comments;
    return { shape: 'comments', comments, allow: methods.join(', '), methods };
  }
  return null;
}

function decodePathSegment(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    throw new NotNoteError('invalid_body', 'Path parameter is not valid percent-encoding');
  }
}

function decodeRouteParam(raw: string, code: string): string {
  const decoded = decodePathSegment(raw);
  if (!isUuid(decoded)) {
    throw new NotNoteError(code, 'Path parameter must be a valid UUID');
  }
  return decoded.toLowerCase();
}

function isPersonalTokenCandidate(authorization: string | undefined): boolean {
  if (authorization === undefined) {
    return false;
  }
  const match = /^[^\s]+ +([^\s]+)$/.exec(authorization);
  return match?.[1]?.startsWith(PERSONAL_TOKEN_PREFIX) === true;
}

function readJsonObject(
  request: IncomingMessage,
  maxBytes = MAX_JSON_BODY_BYTES,
  oversizeCode = 'payload_too_large',
  oversizeMessage = 'Request body exceeds the 1 MiB JSON limit',
  nonObjectCode = 'invalid_json',
  malformedCode = 'invalid_json',
  mayBeMissing = false,
): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let overLimit = false;
    let settled = false;

    const contentLength = Number(request.headers['content-length'] ?? '0');
    if (Number.isFinite(contentLength) && contentLength > maxBytes) {
      overLimit = true;
    }

    request.on('data', (chunk: Buffer | string) => {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      totalBytes += buffer.length;
      if (totalBytes > maxBytes) {
        overLimit = true;
      }
      if (!overLimit) {
        chunks.push(buffer);
      }
    });
    request.on('end', () => {
      if (settled) {
        return;
      }
      settled = true;
      if (overLimit) {
        reject(new NotNoteError(oversizeCode, oversizeMessage));
        return;
      }
      if (mayBeMissing && totalBytes === 0) {
        resolve({});
        return;
      }
      const text = Buffer.concat(chunks).toString('utf8');
      if (text.trim() === '') {
        reject(new NotNoteError(malformedCode, 'Request body must be a non-empty JSON object'));
        return;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        reject(new NotNoteError(malformedCode, 'Request body is not valid JSON'));
        return;
      }
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
        reject(new NotNoteError(nonObjectCode, 'Request body must be a JSON object'));
        return;
      }
      resolve(parsed as Record<string, unknown>);
    });
    request.on('error', (error) => {
      if (!settled) {
        settled = true;
        reject(error);
      }
    });
    request.on('aborted', () => {
      if (!settled) {
        settled = true;
        reject(new NotNoteError('invalid_json', 'Request body was aborted'));
      }
    });
  });
}

function readCsvText(request: IncomingMessage, maxBytes = CSV_IMPORT_MAX_BYTES): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let overLimit = false;
    let settled = false;

    const contentLength = Number(request.headers['content-length'] ?? '0');
    if (Number.isFinite(contentLength) && contentLength > maxBytes) {
      overLimit = true;
    }

    request.on('data', (chunk: Buffer | string) => {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      totalBytes += buffer.length;
      if (totalBytes > maxBytes) {
        overLimit = true;
      }
      if (!overLimit) {
        chunks.push(buffer);
      }
    });
    request.on('end', () => {
      if (settled) {
        return;
      }
      settled = true;
      if (overLimit) {
        reject(new NotNoteError('payload_too_large', 'CSV body exceeds the 5 MiB byte limit'));
        return;
      }
      resolve(Buffer.concat(chunks).toString('utf8'));
    });
    request.on('error', (error) => {
      if (!settled) {
        settled = true;
        reject(error);
      }
    });
    request.on('aborted', () => {
      if (!settled) {
        settled = true;
        reject(new NotNoteError('invalid_csv', 'Request body was aborted'));
      }
    });
  });
}

function parseWorkspaceBody(body: Record<string, unknown>): CreateWorkspaceInput {
  if (!isValidWorkspaceInput(body)) {
    throw new NotNoteError('invalid_body', INVALID_WORKSPACE_MESSAGE);
  }
  return { name: body.name, slug: body.slug };
}

function parseCreatePageBody(body: Record<string, unknown>): CreatePageInput {
  if (!Object.hasOwn(body, 'title') || !isValidTitle(body['title'])) {
    throw new NotNoteError('invalid_body', INVALID_TITLE_MESSAGE);
  }
  const appearance = parsePageAppearance(body);
  const rawParent = body['parentId'];
  if (rawParent === undefined || rawParent === null) {
    return { title: body['title'], parentId: null, ...appearance };
  }
  if (!isUuid(rawParent)) {
    throw new NotNoteError('invalid_body', 'parentId must be a UUID or null');
  }
  return { title: body['title'], parentId: rawParent.toLowerCase(), ...appearance };
}

function parseUpdatePageBody(body: Record<string, unknown>): UpdatePageInput {
  const hasTitle = Object.hasOwn(body, 'title');
  const hasParent = Object.hasOwn(body, 'parentId');
  const appearance = parsePageAppearance(body);
  if (!hasTitle && !hasParent && Object.keys(appearance).length === 0) {
    throw new NotNoteError('invalid_body', EMPTY_PAGE_PATCH_MESSAGE);
  }
  if (hasTitle && !isValidTitle(body['title'])) {
    throw new NotNoteError('invalid_body', INVALID_TITLE_MESSAGE);
  }
  if (hasParent && body['parentId'] !== null && !isUuid(body['parentId'])) {
    throw new NotNoteError('invalid_body', 'parentId must be a UUID or null');
  }
  return {
    ...(hasTitle ? { title: body['title'] as string } : {}),
    ...(hasParent
      ? { parentId: body['parentId'] === null ? null : (body['parentId'] as string).toLowerCase() }
      : {}),
    ...appearance,
  };
}

/**
 * Whether a DELETE is meant for a page in the trash. Without it a client with an old page list could
 * delete a whole subtree for good that somebody else has put in the trash in the meantime.
 */
function parsePermanent(searchParams: URLSearchParams): boolean {
  const raw = searchParams.get('permanent');
  if (raw !== null && raw !== 'true')
    throw new NotNoteError('invalid_query', "permanent must be 'true' when present");
  return raw === 'true';
}

function parseSearchQuery(searchParams: URLSearchParams): string {
  const q = searchParams.get('q');
  if (
    q === null ||
    q.trim().length < 1 ||
    q.length > 200 ||
    q.trim().length > 100 ||
    q.includes('\0')
  ) {
    throw new NotNoteError(
      'invalid_query',
      'q must be non-blank, at most 200 raw characters and 100 trimmed characters, and contain no NUL',
    );
  }
  return q;
}

function workspacePageAccessChecker(
  store: WorkspacePageStore,
  databaseRowsStore?: DatabaseRowsStore,
): PageAccessChecker {
  return async (userId, workspaceId, pageId, action) => {
    let fallbackError: unknown;
    if (store.pageAccessLevel !== undefined) {
      let level:
        Awaited<ReturnType<NonNullable<WorkspacePageStore['pageAccessLevel']>>> | undefined;
      try {
        level = await store.pageAccessLevel(userId, workspaceId, pageId);
      } catch (error) {
        if (
          !(error instanceof NotNoteError) ||
          (error.code !== 'page_not_found' && error.code !== 'workspace_not_found')
        ) {
          throw error;
        }
        fallbackError = error;
      }
      if (level !== undefined) {
        assertPageUpdateAccess(level, action);
        return;
      }
    } else {
      try {
        const pages = await store.listPages(userId, workspaceId);
        if (pages.some((page) => page.id.toLowerCase() === pageId.toLowerCase())) return;
        fallbackError = new NotNoteError('page_not_found', 'Page not found');
      } catch (error) {
        if (
          !(error instanceof NotNoteError) ||
          (error.code !== 'page_not_found' && error.code !== 'workspace_not_found')
        ) {
          throw error;
        }
        fallbackError = error;
      }
    }
    if (databaseRowsStore?.pageAccessLevel !== undefined) {
      try {
        const level = await databaseRowsStore.pageAccessLevel(userId, workspaceId, pageId);
        assertPageUpdateAccess(level, action);
        return;
      } catch (error) {
        if (fallbackError !== undefined) throw fallbackError;
        throw error;
      }
    }
    if (fallbackError !== undefined) throw fallbackError;
    throw new NotNoteError('page_not_found', 'Page not found');
  };
}

function createInMemoryUpdatesForWorkspaceStore(
  store: WorkspacePageStore,
  databaseRowsStore?: DatabaseRowsStore,
): PageUpdatesStore {
  return createInMemoryPageUpdatesStore({
    checkPageAccess: workspacePageAccessChecker(store, databaseRowsStore),
  });
}

function createInMemoryVersionsForWorkspaceStore(
  store: WorkspacePageStore,
  databaseRowsStore?: DatabaseRowsStore,
): PageVersionsStore {
  const checkPageAccess = workspacePageAccessChecker(store, databaseRowsStore);
  return createInMemoryPageVersionsStore({
    checkPageAccess: async (userId, workspaceId, pageId, action) =>
      checkPageAccess(userId, workspaceId, pageId, action === 'create' ? 'append' : 'replay'),
  });
}

function inMemoryRowsFor(store: WorkspacePageStore): DatabaseRowsStore {
  const rows = createInMemoryDatabaseRowsStore({
    pageStore: store,
    ...(store.groupDirectory === undefined ? {} : { groupDirectory: store.groupDirectory }),
    checkMembership: async (userId, workspaceId) => {
      const list = await store.listWorkspaces(userId);
      if (!list.some((w) => w.id.toLowerCase() === workspaceId))
        throw new NotNoteError('workspace_not_found', 'Workspace not found');
    },
  });
  store.groupDirectory?.setDatabaseGroupHooks?.({
    isRestricted: (workspaceId, userId) => rows.isRestrictedByDatabase(workspaceId, userId),
    forgetGroup: (workspaceId, groupId) => rows.forgetGroup(workspaceId, groupId),
  });
  return rows;
}

function inMemorySyntheticImportFor(store: WorkspacePageStore): SyntheticImportService {
  return createInMemorySyntheticImportService({
    createPage: async (userId, ws, title) => {
      const page = await store.createPage(userId, ws, { title });
      return { id: page.id };
    },
    checkWorkspaceAccess: async (userId, ws) => {
      await store.listPages(userId, ws);
    },
  });
}

function parseSyntheticImportBody(body: Record<string, unknown>): string {
  if (!isPlainObject(body) || !Object.hasOwn(body, 'fixtureId')) {
    throw new NotNoteError('invalid_body', "fixtureId must be 'phase1-sample'");
  }
  const keys = Object.keys(body).sort();
  if (keys.length !== 1 || keys[0] !== 'fixtureId' || body['fixtureId'] !== 'phase1-sample') {
    throw new NotNoteError('invalid_body', "fixtureId must be 'phase1-sample'");
  }
  return 'phase1-sample';
}

function sendJsonBody(
  response: ServerResponse,
  status: number,
  body: string,
  extraHeaders: Readonly<Record<string, string>> = {},
): void {
  response.statusCode = status;
  response.setHeader('content-type', 'application/json');
  response.setHeader('cache-control', 'no-store');
  response.setHeader('content-length', Buffer.byteLength(body));
  for (const [key, headerValue] of Object.entries(extraHeaders)) {
    response.setHeader(key, headerValue);
  }
  response.end(body);
}

function sendJson(
  response: ServerResponse,
  status: number,
  value: unknown,
  extraHeaders: Readonly<Record<string, string>> = {},
): void {
  sendJsonBody(response, status, JSON.stringify(value), extraHeaders);
}

function sendCsv(
  response: ServerResponse,
  body: string,
  extraHeaders: Readonly<Record<string, string>>,
): void {
  response.statusCode = 200;
  response.setHeader('content-type', CSV_MIME_TYPE);
  response.setHeader('cache-control', 'no-store');
  response.setHeader('content-length', Buffer.byteLength(body));
  for (const [key, headerValue] of Object.entries(extraHeaders)) {
    response.setHeader(key, headerValue);
  }
  response.end(body);
}

function sendNoContent(response: ServerResponse): void {
  response.statusCode = 204;
  response.setHeader('cache-control', 'no-store');
  response.end();
}

function sendErrorEnvelope(
  response: ServerResponse,
  status: number,
  code: string,
  message: string,
  extraHeaders: Readonly<Record<string, string>> = {},
): void {
  sendJson(response, status, { error: { code, message } }, extraHeaders);
}

export function createApiServer(options: ApiServerOptions = {}): Server {
  const corsOrigin = options.corsOrigin;
  const store = options.store ?? createInMemoryWorkspacePageStore();
  const auth = resolveAuthOptions(options.auth);
  const personalTokenStore = options.personalTokenStore ?? createInMemoryPersonalTokenStore();
  const authHandler = createAuthRouteHandler({ auth, store });
  const databaseRowsStore = options.databaseRowsStore ?? inMemoryRowsFor(store);
  const pageUpdatesStore =
    options.pageUpdatesStore ?? createInMemoryUpdatesForWorkspaceStore(store, databaseRowsStore);
  const pageVersionsStore =
    options.pageVersionsStore ?? createInMemoryVersionsForWorkspaceStore(store, databaseRowsStore);
  const syntheticImportService =
    options.syntheticImportService ?? inMemorySyntheticImportFor(store);
  const { files, onError, notionFetch, notionTimeoutMs } = options;

  const handleError = (response: ServerResponse, error: unknown): void => {
    if (response.writableEnded || response.destroyed) {
      return;
    }
    if (error instanceof NotNoteError) {
      if (error.code === 'forbidden' && !(error instanceof BulkItemError)) {
        sendJson(response, 403, { error: 'forbidden' });
        return;
      }
      const status = DOMAIN_STATUS[error.code];
      if (status !== undefined && error instanceof BulkItemError) {
        const { code, message, index } = error;
        sendJson(response, status, { error: { code, message, index } });
        return;
      }
      if (status !== undefined && error instanceof InvalidFormulaError) {
        const { code, message, issues } = error;
        sendJson(response, status, { error: { code, message, issues } });
        return;
      }
      if (status !== undefined && error instanceof CsvParseError) {
        const { code, message, line } = error;
        sendJson(response, status, { error: { code, message, line } });
        return;
      }
      if (status !== undefined) {
        const extraHeaders: Record<string, string> = {};
        if (error.code === 'invalid_token') {
          extraHeaders['www-authenticate'] = 'Bearer';
          extraHeaders['connection'] = 'close';
        } else if (error.code === 'payload_too_large' || error.code === 'file_too_large') {
          extraHeaders['connection'] = 'close';
        }
        sendErrorEnvelope(response, status, error.code, error.message, extraHeaders);
        return;
      }
    }
    try {
      onError?.(error);
    } catch {
      // Never let an observer failure escape the HTTP handler.
    }
    sendErrorEnvelope(response, 500, 'internal_error', 'Internal server error');
  };

  const server = createServer((request, response) => {
    void handleRequest(request, response).catch((error: unknown) => {
      handleError(response, error);
    });
  });
  // Five minutes in Node, which is too short for a large file on a slow line. The server has one
  // value for all requests, so `handleRequest` keeps the old one for everything but uploads.
  const bodyLimitMs = server.requestTimeout;
  if (files !== undefined) server.requestTimeout = UPLOAD_LIMIT_MS;

  async function handleRequest(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const endBodyLimit = limitBodyTime(request, response, bodyLimitMs);
    if (!server.listening) {
      response.setHeader('connection', 'close');
    }

    if (corsOrigin !== undefined) {
      response.setHeader('vary', 'Origin');
      if (request.headers.origin === corsOrigin) {
        response.setHeader('access-control-allow-origin', corsOrigin);
      }
    }

    const pathname = request.url?.split('?', 1)[0] ?? '';
    if (isAuthRoutePath(pathname)) {
      await authHandler(request, response, pathname);
      return;
    }
    if (pathname !== HEALTH_PATH) {
      const route = matchRoute(pathname);
      if (route === null) {
        response.statusCode = 404;
        response.end();
        return;
      }

      if (request.method === 'OPTIONS') {
        const requestedMethod = request.headers['access-control-request-method'];
        if (
          corsOrigin !== undefined &&
          request.headers.origin === corsOrigin &&
          requestedMethod !== undefined &&
          route.methods.includes(requestedMethod)
        ) {
          response.statusCode = 204;
          response.setHeader('access-control-allow-methods', route.allow);
          response.setHeader(
            'access-control-allow-headers',
            route.shape === 'workspaceNotionApi'
              ? 'authorization, content-type, x-notion-token'
              : 'authorization, content-type',
          );
          response.setHeader('content-length', '0');
          response.end();
          return;
        }
        response.statusCode = 405;
        response.setHeader('allow', route.allow);
        response.setHeader('cache-control', 'no-store');
        response.setHeader('content-length', '0');
        response.end();
        return;
      }

      const sessionUserId = sessionUserIdFromCookie(
        auth,
        request.headersDistinct?.cookie ?? request.headers.cookie,
        auth.now(),
      );
      let userId: string;
      let authMethod: 'session' | 'stub' | 'api_token';
      if (sessionUserId !== null) {
        userId = sessionUserId;
        authMethod = 'session';
      } else {
        const distinctAuthLines = request.headersDistinct?.authorization?.length ?? 1;
        const authorization = request.headers.authorization;
        if (isPersonalTokenCandidate(authorization)) {
          const token = parseBearerPersonalToken(authorization, distinctAuthLines);
          const tokenUserId = token === null ? null : await personalTokenStore.resolve(token);
          if (tokenUserId === null) {
            request.resume();
            sendErrorEnvelope(response, 401, 'invalid_token', 'Invalid API token', {
              'www-authenticate': 'Bearer',
              connection: 'close',
            });
            return;
          }
          userId = tokenUserId;
          authMethod = 'api_token';
        } else {
          const rawSubject = auth.stubEnabled
            ? parseStubSubject(authorization, distinctAuthLines)
            : null;
          if (rawSubject === null) {
            request.resume();
            sendErrorEnvelope(
              response,
              401,
              'invalid_token',
              auth.stubEnabled
                ? 'Missing or malformed stub bearer token'
                : 'Missing or invalid session cookie',
              {
                'www-authenticate': 'Bearer',
                connection: 'close',
              },
            );
            return;
          }
          userId = resolveStubUserId(rawSubject);
          authMethod = 'stub';
        }
      }

      if (request.method === undefined || !route.methods.includes(request.method)) {
        request.resume();
        sendErrorEnvelope(response, 405, 'method_not_allowed', 'Method not allowed', {
          allow: route.allow,
        });
        return;
      }

      const method = request.method;

      if (route.shape === 'authTokens' || route.shape === 'authToken') {
        if (authMethod === 'api_token') {
          request.resume();
          throw new NotNoteError('forbidden', 'Forbidden');
        }
        if (route.shape === 'authTokens') {
          if (method === 'GET') {
            request.resume();
            const tokens = await personalTokenStore.list(userId);
            sendJson(response, 200, { tokens: [...tokens] });
            return;
          }
          const body = await readJsonObject(request);
          const name = parsePersonalTokenName(body);
          const created = await personalTokenStore.create(userId, name);
          sendJson(response, 201, { token: created.token, apiToken: created.apiToken });
          return;
        }
        request.resume();
        const tokenId = decodeRouteParam(route.param ?? '', 'invalid_token_id');
        const revoked = await personalTokenStore.revoke(userId, tokenId);
        if (!revoked) {
          throw new NotNoteError('token_not_found', 'Token not found');
        }
        sendNoContent(response);
        return;
      }

      if (route.shape === 'workspaces') {
        if (method === 'GET') {
          request.resume();
          const workspaces = await store.listWorkspaces(userId);
          sendJson(response, 200, workspaces);
          return;
        }
        const body = await readJsonObject(request);
        const created = await store.createWorkspace(userId, parseWorkspaceBody(body));
        sendJson(response, 201, created);
        return;
      }

      if (route.shape === 'workspaceDetail') {
        const workspaceId = decodeRouteParam(route.param ?? '', 'invalid_workspace_id');
        if (method === 'GET') {
          request.resume();
          const getWorkspace = store.getWorkspace;
          if (getWorkspace === undefined) {
            throw new NotNoteError('workspace_not_found', 'Workspace not found');
          }
          sendJson(response, 200, await getWorkspace.call(store, userId, workspaceId));
          return;
        }
        const body = await readJsonObject(request);
        const renameWorkspace = store.renameWorkspace;
        if (renameWorkspace === undefined) {
          throw new NotNoteError('workspace_not_found', 'Workspace not found');
        }
        sendJson(response, 200, await renameWorkspace.call(store, userId, workspaceId, body));
        return;
      }

      if (route.shape === 'workspaceMembers') {
        const workspaceId = decodeRouteParam(route.param ?? '', 'invalid_workspace_id');
        if (method === 'GET') {
          request.resume();
          const listWorkspaceMembers = store.listWorkspaceMembers;
          if (listWorkspaceMembers === undefined) {
            throw new NotNoteError('workspace_not_found', 'Workspace not found');
          }
          const members = await listWorkspaceMembers.call(store, userId, workspaceId);
          sendJson(response, 200, { members });
          return;
        }
        const body = await readJsonObject(request);
        const addWorkspaceMember = store.addWorkspaceMember;
        if (addWorkspaceMember === undefined) {
          throw new NotNoteError('workspace_not_found', 'Workspace not found');
        }
        const { member, added } = await addWorkspaceMember.call(store, userId, workspaceId, body);
        sendJson(response, added ? 201 : 200, member);
        return;
      }

      if (route.shape === 'workspaceGroups') {
        const workspaceId = decodeRouteParam(route.param ?? '', 'invalid_workspace_id');
        if (method === 'GET') {
          request.resume();
          const listGroups = store.listGroups;
          if (listGroups === undefined) {
            throw new NotNoteError('workspace_not_found', 'Workspace not found');
          }
          const groups = await listGroups.call(store, userId, workspaceId);
          sendJson(response, 200, { groups: [...groups] });
          return;
        }
        const body = await readJsonObject(request);
        const createGroup = store.createGroup;
        if (createGroup === undefined) {
          throw new NotNoteError('workspace_not_found', 'Workspace not found');
        }
        sendJson(response, 201, await createGroup.call(store, userId, workspaceId, body));
        return;
      }

      if (route.shape === 'workspaceGroup') {
        const workspaceId = decodeRouteParam(route.param ?? '', 'invalid_workspace_id');
        const groupId = decodeRouteParam(route.secondParam ?? '', 'invalid_body');
        if (method === 'DELETE') {
          request.resume();
          const deleteGroup = store.deleteGroup;
          if (deleteGroup === undefined) {
            throw new NotNoteError('group_not_found', 'Group not found');
          }
          await deleteGroup.call(store, userId, workspaceId, groupId);
          sendNoContent(response);
          return;
        }
        const body = await readJsonObject(request);
        const renameGroup = store.renameGroup;
        if (renameGroup === undefined) {
          throw new NotNoteError('group_not_found', 'Group not found');
        }
        sendJson(response, 200, await renameGroup.call(store, userId, workspaceId, groupId, body));
        return;
      }

      if (route.shape === 'groupMember') {
        request.resume();
        const workspaceId = decodeRouteParam(route.param ?? '', 'invalid_workspace_id');
        const groupId = decodeRouteParam(route.secondParam ?? '', 'invalid_body');
        const targetUserId = decodeRouteParam(route.thirdParam ?? '', 'invalid_body');
        if (method === 'PUT') {
          const addGroupMember = store.addGroupMember;
          if (addGroupMember === undefined) {
            throw new NotNoteError('group_not_found', 'Group not found');
          }
          await addGroupMember.call(store, userId, workspaceId, groupId, targetUserId);
        } else {
          const removeGroupMember = store.removeGroupMember;
          if (removeGroupMember === undefined) {
            throw new NotNoteError('group_not_found', 'Group not found');
          }
          await removeGroupMember.call(store, userId, workspaceId, groupId, targetUserId);
        }
        sendNoContent(response);
        return;
      }

      if (route.shape === 'workspaceNotionApi') {
        const workspaceId = decodeRouteParam(route.param ?? '', 'invalid_workspace_id');
        const getWorkspace = store.getWorkspace;
        if (getWorkspace !== undefined) {
          await getWorkspace.call(store, userId, workspaceId);
        } else {
          await store.listPages(userId, workspaceId);
        }
        const body = await readJsonObject(
          request,
          MAX_NOTION_PROXY_JSON_BODY_BYTES,
          'payload_too_large',
          'Request body exceeds the 64 KiB JSON limit',
        );
        const input = parseNotionProxyBody(body);
        const token = parseNotionTokenHeader(request.headersDistinct?.['x-notion-token']);
        const result = await proxyNotionRequest({
          token,
          method: input.method,
          path: input.path,
          ...(input.body === undefined ? {} : { body: input.body }),
          ...(notionFetch === undefined ? {} : { fetchImpl: notionFetch }),
          ...(notionTimeoutMs === undefined ? {} : { timeoutMs: notionTimeoutMs }),
        });
        sendJson(response, 200, result);
        return;
      }

      if (route.shape === 'workspacePages') {
        const workspaceId = decodeRouteParam(route.param ?? '', 'invalid_workspace_id');
        if (method === 'GET') {
          request.resume();
          const pages = await store.listPages(userId, workspaceId);
          sendJson(response, 200, pages);
          return;
        }
        const body = await readJsonObject(request);
        const created = await store.createPage(userId, workspaceId, parseCreatePageBody(body));
        sendJson(response, 201, created);
        return;
      }

      if (route.shape === 'workspaceBulkMovePages') {
        const workspaceId = decodeRouteParam(route.param ?? '', 'invalid_workspace_id');
        const body = await readJsonObject(request);
        const input = parseBulkMoveBody(body);
        const bulkMovePages = store.bulkMovePages;
        if (bulkMovePages === undefined) {
          throw new NotNoteError('workspace_not_found', 'Workspace not found');
        }
        const result = await bulkMovePages.call(store, userId, workspaceId, input);
        sendJson(response, 200, result);
        return;
      }

      if (route.shape === 'search') {
        request.resume();
        const workspaceId = decodeRouteParam(route.param ?? '', 'invalid_workspace_id');
        const searchParams = new URL(request.url ?? '/', 'http://localhost').searchParams;
        const query = parseSearchQuery(searchParams);
        const searchFn = store.searchPages;
        if (searchFn === undefined) {
          throw new NotNoteError('internal_error', 'Page search is not supported');
        }
        const pages = await searchFn.call(store, userId, workspaceId, query);
        sendJson(response, 200, { pages: [...pages] });
        return;
      }

      if (route.shape === 'pageSearchText') {
        const workspaceId = decodeRouteParam(route.param ?? '', 'invalid_workspace_id');
        const pageId = decodeRouteParam(route.secondParam ?? '', 'invalid_page_id');
        const body = await readJsonObject(
          request,
          MAX_SEARCH_TEXT_JSON_BODY_BYTES,
          'payload_too_large',
          'Request body exceeds the 1 MiB JSON limit',
        );
        const text = parsePageSearchTextBody(body);
        const setPageSearchText = store.setPageSearchText;
        if (setPageSearchText === undefined) {
          throw new NotNoteError('internal_error', 'Page search text is not supported');
        }
        try {
          await setPageSearchText.call(store, userId, workspaceId, pageId, text);
        } catch (error) {
          const setRowPageSearchText = databaseRowsStore.setPageSearchText;
          if (
            setRowPageSearchText === undefined ||
            !(error instanceof NotNoteError) ||
            error.code !== 'page_not_found'
          ) {
            throw error;
          }
          await setRowPageSearchText.call(databaseRowsStore, userId, workspaceId, pageId, text);
        }
        sendNoContent(response);
        return;
      }

      if (route.shape === 'pageVersions') {
        const workspaceId = decodeRouteParam(route.param ?? '', 'invalid_workspace_id');
        const pageId = decodeRouteParam(route.secondParam ?? '', 'invalid_page_id');
        if (method === 'GET') {
          request.resume();
          const searchParams = new URL(request.url ?? '/', 'http://localhost').searchParams;
          const limit = parsePageVersionLimit(searchParams.get('limit'));
          const listed = await pageVersionsStore.list(userId, workspaceId, pageId, limit);
          sendJson(response, 200, { versions: [...listed.versions], hasMore: listed.hasMore });
          return;
        }
        const body = await readJsonObject(
          request,
          MAX_UPDATE_JSON_BODY_BYTES,
          'invalid_body',
          'Request body is too large for a page version',
        );
        const snapshot = decodePageVersionSnapshotBase64(body['snapshot']);
        const created = await pageVersionsStore.create(userId, workspaceId, pageId, snapshot);
        sendJson(response, created.created ? 201 : 200, created.version);
        return;
      }

      if (route.shape === 'pageVersion') {
        request.resume();
        const workspaceId = decodeRouteParam(route.param ?? '', 'invalid_workspace_id');
        const pageId = decodeRouteParam(route.secondParam ?? '', 'invalid_page_id');
        const versionId = decodeRouteParam(route.thirdParam ?? '', 'invalid_page_version_id');
        const version = await pageVersionsStore.get(userId, workspaceId, pageId, versionId);
        sendJson(response, 200, version);
        return;
      }

      if (route.shape === 'pageUpdates') {
        const workspaceId = decodeRouteParam(route.param ?? '', 'invalid_workspace_id');
        const pageId = decodeRouteParam(route.secondParam ?? '', 'invalid_page_id');
        if (method === 'GET') {
          request.resume();
          const searchParams = new URL(request.url ?? '/', 'http://localhost').searchParams;
          const afterSeq = parsePageUpdateAfterSeq(searchParams.get('afterSeq'));
          const limit = parsePageUpdateLimit(searchParams.get('limit'));
          const partial = parsePageUpdatePartial(searchParams.get('partial'));
          const replayed = await pageUpdatesStore.replay(
            userId,
            workspaceId,
            pageId,
            afterSeq,
            limit,
          );
          sendJson(response, 200, toReplayReply(replayed, limit, partial));
          return;
        }
        const body = await readJsonObject(
          request,
          MAX_UPDATE_JSON_BODY_BYTES,
          'invalid_body',
          'Request body is too large for a page update',
        );
        const updateBuffer = decodePageUpdateBase64(body['update']);
        const appended = await pageUpdatesStore.append(userId, workspaceId, pageId, updateBuffer);
        sendJson(response, 201, {
          seq: appended.seq,
          createdAt: appended.createdAt,
        });
        return;
      }

      if (route.shape === 'pageDuplicate') {
        const workspaceId = decodeRouteParam(route.param ?? '', 'invalid_workspace_id');
        const pageId = decodeRouteParam(route.secondParam ?? '', 'invalid_page_id');
        const body = await readJsonObject(
          request,
          undefined,
          'invalid_body',
          undefined,
          'invalid_body',
          'invalid_body',
          true,
        );
        const input = parseDuplicatePageBody(body);
        const createPageCopies = store.createPageCopies;
        if (createPageCopies === undefined) {
          throw new NotNoteError('page_not_found', 'Page not found');
        }
        assertDuplicateUpdatesStore(pageUpdatesStore);
        const batch = await createPageCopies.call(store, userId, workspaceId, pageId, input);
        const contentFailed = await copyDuplicatedPageContents(
          userId,
          workspaceId,
          batch.copies,
          pageUpdatesStore,
        );
        const { copies, skippedUnreadable } = batch;
        const root = copies[0]?.page;
        if (root === undefined) throw new Error('Duplicate returned no root page');
        const result: DuplicatePageResult = {
          ...root,
          copiedPageIds: copies.map((entry) => entry.page.id),
          skipped: skippedUnreadable + contentFailed,
        };
        sendJson(response, 201, result);
        return;
      }

      if (route.shape === 'pageBreadcrumbs') {
        request.resume();
        const workspaceId = decodeRouteParam(route.param ?? '', 'invalid_workspace_id');
        const pageId = decodeRouteParam(route.secondParam ?? '', 'invalid_page_id');
        const listPageBreadcrumbs = store.listPageBreadcrumbs;
        if (listPageBreadcrumbs === undefined) {
          throw new NotNoteError('page_not_found', 'Page not found');
        }
        const ancestors = await listPageBreadcrumbs.call(store, userId, workspaceId, pageId);
        sendJson(response, 200, { ancestors: [...ancestors] });
        return;
      }

      if (route.shape === 'fileSettings') {
        request.resume();
        const maxBytes = files?.maxBytes ?? 0;
        sendJson(response, 200, { uploads: files !== undefined, maxBytes });
        return;
      }

      if (
        route.shape === 'pageFiles' ||
        route.shape === 'pageFile' ||
        route.shape === 'pageFileDetails'
      ) {
        const target = {
          workspaceId: decodeRouteParam(route.param ?? '', 'invalid_workspace_id'),
          pageId: decodeRouteParam(route.secondParam ?? '', 'invalid_page_id'),
          userId: userId.toLowerCase(),
        };
        const exchange = { request, response, files };
        if (route.shape === 'pageFiles') {
          // An upload has its own limits.
          if (files !== undefined) endBodyLimit();
          sendJson(response, 201, await uploadFile(exchange, target));
          return;
        }
        request.resume();
        const fileId = decodeRouteParam(route.thirdParam ?? '', 'invalid_file_id');
        if (route.shape === 'pageFileDetails') {
          sendJson(response, 200, await fileDetails(exchange, target, fileId));
          return;
        }
        if (method === 'GET') {
          await downloadFile(exchange, target, fileId);
          return;
        }
        await removeFile(exchange, target, fileId);
        sendNoContent(response);
        return;
      }

      if (route.shape === 'workspaceDatabases') {
        const workspaceId = decodeRouteParam(route.param ?? '', 'invalid_workspace_id');
        if (method === 'GET') {
          request.resume();
          if (databaseRowsStore.listDatabases === undefined)
            throw new NotNoteError('data_source_not_found', 'Not found');
          const databases = await databaseRowsStore.listDatabases(userId, workspaceId);
          sendJson(response, 200, { databases });
          return;
        }
        const body = await readJsonObject(request);
        const input = validateCreateDatabaseInput(body);
        const created = await databaseRowsStore.createDatabase(userId, workspaceId, input);
        sendJson(response, 201, created);
        return;
      }

      if (route.shape === 'databaseDuplicate') {
        const workspaceId = decodeRouteParam(route.param ?? '', 'invalid_workspace_id');
        const databaseId = decodeRouteParam(route.secondParam ?? '', 'invalid_body');
        const body = await readJsonObject(
          request,
          undefined,
          'invalid_body',
          undefined,
          'invalid_body',
          'invalid_body',
          true,
        );
        const options = parseDuplicateDatabaseBody(body);
        const duplicateDatabase = databaseRowsStore.duplicateDatabase;
        if (!duplicateDatabase) throw new NotNoteError('database_not_found', 'Database not found');
        const getDatabase = databaseRowsStore.getDatabase;
        if (!getDatabase) throw new NotNoteError('database_not_found', 'Database not found');
        await getDatabase.call(databaseRowsStore, userId, workspaceId, databaseId);
        if (options.includeRows) assertDuplicateUpdatesStore(pageUpdatesStore);
        const result = await duplicateDatabase.call(
          databaseRowsStore,
          userId,
          workspaceId,
          databaseId,
          options,
        );
        const { database } = result;
        if (options.includeRows && result.pageCopies.length > 0) {
          try {
            await copyPageUpdates(
              userId,
              workspaceId,
              result.pageCopies.map(({ sourcePageId, pageId }) => ({
                sourceId: sourcePageId,
                targetId: pageId,
              })),
              pageUpdatesStore,
            );
          } catch (error) {
            throw new NotNoteError(
              'duplicate_content_failed',
              `Database ${database.id} was created but copying row page content failed; the duplicate is incomplete`,
              { cause: error },
            );
          }
        }
        sendJson(response, 201, {
          id: database.id,
          dataSourceId: database.dataSourceId,
          title: database.title,
          properties: database.properties,
          ...(database.parentId === undefined ? {} : { parentId: database.parentId }),
          copiedRows: result.copiedRows,
          skipped: result.skipped,
        });
        return;
      }

      if (route.shape === 'workspaceDatabase') {
        const workspaceId = decodeRouteParam(route.param ?? '', 'invalid_workspace_id');
        const databaseId = decodeRouteParam(route.secondParam ?? '', 'invalid_body');
        if (method === 'GET') {
          request.resume();
          const getDatabase = databaseRowsStore.getDatabase;
          if (!getDatabase) throw new NotNoteError('database_not_found', 'Database not found');
          const database = await getDatabase.call(
            databaseRowsStore,
            userId,
            workspaceId,
            databaseId,
          );
          sendJson(response, 200, database);
          return;
        }
        const body = await readJsonObject(request);
        const renameDatabase = databaseRowsStore.renameDatabase;
        if (!renameDatabase) throw new NotNoteError('database_not_found', 'Database not found');
        const updated = await renameDatabase.call(
          databaseRowsStore,
          userId,
          workspaceId,
          databaseId,
          body,
        );
        sendJson(response, 200, updated);
        return;
      }

      if (route.shape === 'databaseGrants') {
        const workspaceId = decodeRouteParam(route.param ?? '', 'invalid_workspace_id');
        const databaseId = decodeRouteParam(route.secondParam ?? '', 'invalid_body');
        if (method === 'GET') {
          request.resume();
          const listDatabaseGrants = databaseRowsStore.listDatabaseGrants;
          if (!listDatabaseGrants)
            throw new NotNoteError('database_not_found', 'Database not found');
          const grants = await listDatabaseGrants.call(
            databaseRowsStore,
            userId,
            workspaceId,
            databaseId,
          );
          const listDatabaseGroupGrants = databaseRowsStore.listDatabaseGroupGrants;
          const groupGrants =
            listDatabaseGroupGrants === undefined
              ? []
              : await listDatabaseGroupGrants.call(
                  databaseRowsStore,
                  userId,
                  workspaceId,
                  databaseId,
                );
          sendJson(response, 200, { grants: [...grants], groupGrants: [...groupGrants] });
          return;
        }
        request.resume();
        sendErrorEnvelope(response, 405, 'method_not_allowed', 'Method not allowed', {
          allow: 'GET',
        });
        return;
      }

      if (route.shape === 'databaseGrant') {
        const workspaceId = decodeRouteParam(route.param ?? '', 'invalid_workspace_id');
        const databaseId = decodeRouteParam(route.secondParam ?? '', 'invalid_body');
        const targetUserId = decodeRouteParam(route.thirdParam ?? '', 'invalid_body');
        if (method === 'PUT') {
          const body = await readJsonObject(request);
          const level: unknown = body['level'];
          if (
            !isPlainObject(body) ||
            Object.keys(body).length !== 1 ||
            !Object.hasOwn(body, 'level') ||
            !isAccessLevel(level)
          ) {
            throw new NotNoteError(
              'invalid_body',
              'Body must be an object with only a valid level',
            );
          }
          const putDatabaseGrant = databaseRowsStore.putDatabaseGrant;
          if (!putDatabaseGrant) throw new NotNoteError('database_not_found', 'Database not found');
          const granted = await putDatabaseGrant.call(
            databaseRowsStore,
            userId,
            workspaceId,
            databaseId,
            targetUserId,
            level,
          );
          sendJson(response, 200, granted);
          return;
        }
        if (method === 'DELETE') {
          request.resume();
          const deleteDatabaseGrant = databaseRowsStore.deleteDatabaseGrant;
          if (!deleteDatabaseGrant)
            throw new NotNoteError('database_not_found', 'Database not found');
          await deleteDatabaseGrant.call(
            databaseRowsStore,
            userId,
            workspaceId,
            databaseId,
            targetUserId,
          );
          response.statusCode = 204;
          response.setHeader('cache-control', 'no-store');
          response.end();
          return;
        }
        request.resume();
        sendErrorEnvelope(response, 405, 'method_not_allowed', 'Method not allowed', {
          allow: 'PUT, DELETE',
        });
        return;
      }

      if (route.shape === 'databaseGroupGrant') {
        const workspaceId = decodeRouteParam(route.param ?? '', 'invalid_workspace_id');
        const databaseId = decodeRouteParam(route.secondParam ?? '', 'invalid_body');
        const groupId = decodeRouteParam(route.thirdParam ?? '', 'invalid_body');
        if (method === 'DELETE') {
          request.resume();
          const deleteDatabaseGroupGrant = databaseRowsStore.deleteDatabaseGroupGrant;
          if (!deleteDatabaseGroupGrant)
            throw new NotNoteError('database_not_found', 'Database not found');
          await deleteDatabaseGroupGrant.call(
            databaseRowsStore,
            userId,
            workspaceId,
            databaseId,
            groupId,
          );
          sendNoContent(response);
          return;
        }
        const body = await readJsonObject(request);
        const level: unknown = body['level'];
        if (
          !isPlainObject(body) ||
          Object.keys(body).length !== 1 ||
          !Object.hasOwn(body, 'level') ||
          !isAccessLevel(level)
        ) {
          throw new NotNoteError('invalid_body', 'Body must be an object with only a valid level');
        }
        const putDatabaseGroupGrant = databaseRowsStore.putDatabaseGroupGrant;
        if (!putDatabaseGroupGrant)
          throw new NotNoteError('database_not_found', 'Database not found');
        const granted = await putDatabaseGroupGrant.call(
          databaseRowsStore,
          userId,
          workspaceId,
          databaseId,
          groupId,
          level,
        );
        sendJson(response, 200, granted);
        return;
      }

      if (route.shape === 'dataSourceBulkRows') {
        const workspaceId = decodeRouteParam(route.param ?? '', 'invalid_workspace_id');
        const dataSourceId = decodeRouteParam(route.secondParam ?? '', 'invalid_data_source_id');
        if (method !== 'POST') {
          request.resume();
          sendErrorEnvelope(response, 405, 'method_not_allowed', 'Method not allowed', {
            allow: 'POST',
          });
          return;
        }
        const body = await readJsonObject(request);
        const bulkAddRows = databaseRowsStore.bulkAddRows;
        if (!bulkAddRows) throw new NotNoteError('data_source_not_found', 'Not found');
        const created = await bulkAddRows.call(
          databaseRowsStore,
          userId,
          workspaceId,
          dataSourceId,
          body,
        );
        sendJson(response, 201, { rows: created });
        return;
      }

      if (route.shape === 'dataSourceBulkUpdate' || route.shape === 'dataSourceBulkDelete') {
        const workspaceId = decodeRouteParam(route.param ?? '', 'invalid_workspace_id');
        const dataSourceId = decodeRouteParam(route.secondParam ?? '', 'invalid_data_source_id');
        const body = await readJsonObject(
          request,
          undefined,
          undefined,
          undefined,
          'invalid_body',
          'invalid_body',
        );
        const target = [userId, workspaceId, dataSourceId, body] as const;
        const { bulkUpdateRows, bulkDeleteRows } = databaseRowsStore;
        if (route.shape === 'dataSourceBulkUpdate') {
          if (!bulkUpdateRows) throw new NotNoteError('data_source_not_found', 'Not found');
          const rows = await bulkUpdateRows.call(databaseRowsStore, ...target);
          sendJson(response, 200, { rows });
          return;
        }
        if (!bulkDeleteRows) throw new NotNoteError('data_source_not_found', 'Not found');
        await bulkDeleteRows.call(databaseRowsStore, ...target);
        response.statusCode = 204;
        response.setHeader('cache-control', 'no-store');
        response.end();
        return;
      }

      if (route.shape === 'dataSourceRowsCsv') {
        const workspaceId = decodeRouteParam(route.param ?? '', 'invalid_workspace_id');
        const dataSourceId = decodeRouteParam(route.secondParam ?? '', 'invalid_data_source_id');
        const searchParams = new URL(request.url ?? '/', 'http://localhost').searchParams;
        if (method === 'GET') {
          request.resume();
          const { query, escape } = parseExportRowsQueryParams(searchParams);
          const exportRows = databaseRowsStore.exportRows;
          if (!exportRows) throw new NotNoteError('data_source_not_found', 'Not found');
          const result = await exportRows.call(
            databaseRowsStore,
            userId,
            workspaceId,
            dataSourceId,
            query,
          );
          const rows = result.rows.slice(0, query.limit);
          const truncated = result.truncated || result.rows.length > query.limit;
          const body = buildCsvExport(result.properties, rows, { escape });
          sendCsv(response, body, {
            'content-disposition': csvContentDisposition(result.title),
            'x-truncated': truncated ? 'true' : 'false',
          });
          return;
        }

        try {
          if (!isCsvContentType(request.headers['content-type'])) {
            throw new NotNoteError(
              'unsupported_media_type',
              'Content-Type must be text/csv or text/csv; charset=utf-8',
            );
          }
          const rawAtomic = searchParams.get('atomic');
          if (rawAtomic !== null && rawAtomic !== 'true' && rawAtomic !== 'false') {
            throw new NotNoteError(
              'invalid_query',
              "atomic must be 'true' or 'false' when present",
            );
          }
          const atomic = rawAtomic === 'true';
          const titleColumn = searchParams.get('titleColumn');
          const csv = await readCsvText(request);
          const importCsvRows = databaseRowsStore.importCsvRows;
          if (!importCsvRows) throw new NotNoteError('data_source_not_found', 'Not found');
          const result = await importCsvRows.call(
            databaseRowsStore,
            userId,
            workspaceId,
            dataSourceId,
            csv,
            { ...(titleColumn !== null ? { titleColumn } : {}), atomic },
          );
          if (atomic && result.failed > 0) {
            const { failed, skippedColumns, failures, warnings } = result;
            sendJson(response, 400, {
              error: {
                code: 'invalid_csv_rows',
                message: `${failed} CSV row(s) failed validation; no rows were created`,
              },
              created: 0,
              failed,
              skippedColumns,
              failures,
              warnings,
            });
            return;
          }
          sendJson(response, result.created > 0 ? 201 : 200, result);
          return;
        } catch (error) {
          if (!request.complete) {
            response.setHeader('connection', 'close');
            request.resume();
          }
          throw error;
        }
      }

      if (route.shape === 'dataSourceRows') {
        const workspaceId = decodeRouteParam(route.param ?? '', 'invalid_workspace_id');
        const dataSourceId = decodeRouteParam(route.secondParam ?? '', 'invalid_data_source_id');
        if (method === 'GET') {
          request.resume();
          const searchParams = new URL(request.url ?? '/', 'http://localhost').searchParams;
          const query = parseListRowsQueryParams(searchParams);
          const result = await databaseRowsStore.listRows(userId, workspaceId, dataSourceId, query);
          sendJson(response, 200, result);
          return;
        }
        const body = await readJsonObject(request);
        const values: unknown = body['values'];
        if (!isPlainObject(values)) {
          throw new NotNoteError('invalid_body', 'values must be a plain object');
        }
        const created = await databaseRowsStore.addRow(userId, workspaceId, dataSourceId, values);
        sendJson(response, 201, created);
        return;
      }

      if (route.shape === 'dataSourceRowsDuplicate') {
        const workspaceId = decodeRouteParam(route.param ?? '', 'invalid_workspace_id');
        const dataSourceId = decodeRouteParam(route.secondParam ?? '', 'invalid_data_source_id');
        const body = await readJsonObject(
          request,
          undefined,
          'invalid_body',
          undefined,
          'invalid_body',
          'invalid_body',
          true,
        );
        const rowIds = parseDuplicateRowsBody(body);
        const duplicateRows = databaseRowsStore.duplicateRows;
        if (!duplicateRows) throw new NotNoteError('data_source_not_found', 'Not found');
        const preflight = databaseRowsStore.preflightDuplicateRows;
        if (preflight !== undefined) {
          const plan = await preflight.call(
            databaseRowsStore,
            userId,
            workspaceId,
            dataSourceId,
            rowIds,
          );
          if (plan.copyable === 0) {
            sendJson(response, 201, { created: [], skipped: plan.skipped, failures: [] });
            return;
          }
        }
        assertDuplicateUpdatesStore(pageUpdatesStore);
        const result = await duplicateRows.call(
          databaseRowsStore,
          userId,
          workspaceId,
          dataSourceId,
          rowIds,
        );
        const failures = await copyDuplicatedRowContents(
          userId,
          workspaceId,
          result.created,
          pageUpdatesStore,
        );
        sendJson(response, 201, {
          created: result.created.map(({ rowId, pageId }) => ({ rowId, pageId })),
          skipped: result.skipped,
          failures,
        });
        return;
      }

      if (route.shape === 'dataSourceRowsQuery') {
        const workspaceId = decodeRouteParam(route.param ?? '', 'invalid_workspace_id');
        const dataSourceId = decodeRouteParam(route.secondParam ?? '', 'invalid_data_source_id');
        if (new URL(request.url ?? '/', 'http://localhost').search !== '')
          throw new NotNoteError('invalid_query', 'Send filters, sorts, and paging in the body');
        const body = await readJsonObject(
          request,
          undefined,
          undefined,
          undefined,
          'invalid_body',
          'invalid_body',
        );
        const query = parseRowsQueryBody(body);
        const queryRows = databaseRowsStore.queryRows;
        if (!queryRows) throw new NotNoteError('data_source_not_found', 'Not found');
        const result = await queryRows.call(
          databaseRowsStore,
          userId,
          workspaceId,
          dataSourceId,
          query,
        );
        sendJson(response, 200, toViewRowsResult(result, query.page));
        return;
      }

      if (route.shape === 'dataSourceRowsCount' || route.shape === 'viewRowsCount') {
        const ofView = route.shape === 'viewRowsCount';
        const workspaceId = decodeRouteParam(route.param ?? '', 'invalid_workspace_id');
        const dataSourceId = decodeRouteParam(route.secondParam ?? '', 'invalid_data_source_id');
        const viewId = ofView ? decodeRouteParam(route.thirdParam ?? '', 'invalid_body') : '';
        if (ofView) request.resume();
        if (new URL(request.url ?? '/', 'http://localhost').search !== '')
          throw new NotNoteError('invalid_query', 'A count takes no query parameters');
        const source = ofView
          ? { viewId }
          : parseRowCountBody(
              await readJsonObject(
                request,
                undefined,
                undefined,
                undefined,
                'invalid_body',
                'invalid_body',
              ),
            );
        const countRows = databaseRowsStore.countRows;
        if (!countRows) throw new NotNoteError('data_source_not_found', 'Not found');
        const count = await countRows.call(
          databaseRowsStore,
          userId,
          workspaceId,
          dataSourceId,
          source,
        );
        sendJson(response, 200, { count });
        return;
      }

      if (route.shape === 'views') {
        const workspaceId = decodeRouteParam(route.param ?? '', 'invalid_workspace_id');
        const dataSourceId = decodeRouteParam(route.secondParam ?? '', 'invalid_data_source_id');
        if (method === 'GET') {
          request.resume();
          const listViews = databaseRowsStore.listViews;
          if (!listViews) throw new Error('database views unsupported');
          const views = await listViews.call(databaseRowsStore, userId, workspaceId, dataSourceId);
          sendJsonBody(response, 200, serializeDatabaseViewListJson(views));
          return;
        }
        const body = await readJsonObject(request);
        const createView = databaseRowsStore.createView;
        if (!createView) throw new Error('database views unsupported');
        const created = await createView.call(
          databaseRowsStore,
          userId,
          workspaceId,
          dataSourceId,
          body,
        );
        sendJsonBody(response, 201, serializeDatabaseViewJson(created));
        return;
      }

      if (route.shape === 'dataSourceViewsOrder') {
        const workspaceId = decodeRouteParam(route.param ?? '', 'invalid_workspace_id');
        const dataSourceId = decodeRouteParam(route.secondParam ?? '', 'invalid_data_source_id');
        const body = await readJsonObject(request);
        const reorderViews = databaseRowsStore.reorderViews;
        if (!reorderViews) throw new NotNoteError('data_source_not_found', 'Not found');
        const views = await reorderViews.call(
          databaseRowsStore,
          userId,
          workspaceId,
          dataSourceId,
          body,
        );
        sendJsonBody(response, 200, serializeDatabaseViewListJson(views));
        return;
      }

      if (route.shape === 'viewDuplicate') {
        const workspaceId = decodeRouteParam(route.param ?? '', 'invalid_workspace_id');
        const dataSourceId = decodeRouteParam(route.secondParam ?? '', 'invalid_data_source_id');
        const viewId = decodeRouteParam(route.thirdParam ?? '', 'invalid_body');
        const body = await readJsonObject(request);
        const duplicateView = databaseRowsStore.duplicateView;
        if (!duplicateView) throw new Error('database views unsupported');
        const duplicated = await duplicateView.call(
          databaseRowsStore,
          userId,
          workspaceId,
          dataSourceId,
          viewId,
          body,
        );
        sendJsonBody(response, 201, serializeDatabaseViewJson(duplicated));
        return;
      }

      if (route.shape === 'viewRows') {
        const workspaceId = decodeRouteParam(route.param ?? '', 'invalid_workspace_id');
        const dataSourceId = decodeRouteParam(route.secondParam ?? '', 'invalid_data_source_id');
        const viewId = decodeRouteParam(route.thirdParam ?? '', 'invalid_body');
        request.resume();
        const searchParams = new URL(request.url ?? '/', 'http://localhost').searchParams;
        const page = parseViewRowsQueryParams(searchParams);
        const listViewRows = databaseRowsStore.listViewRows;
        if (!listViewRows) throw new NotNoteError('view_not_found', 'View not found');
        const result = await listViewRows.call(
          databaseRowsStore,
          userId,
          workspaceId,
          dataSourceId,
          viewId,
          page,
        );
        sendJson(response, 200, toViewRowsResult(result, page));
        return;
      }

      if (route.shape === 'view') {
        const workspaceId = decodeRouteParam(route.param ?? '', 'invalid_workspace_id');
        const dataSourceId = decodeRouteParam(route.secondParam ?? '', 'invalid_data_source_id');
        const viewId = decodeRouteParam(route.thirdParam ?? '', 'invalid_body');
        if (method === 'GET') {
          request.resume();
          const getView = databaseRowsStore.getView;
          if (!getView) throw new NotNoteError('view_not_found', 'View not found');
          const view = await getView.call(
            databaseRowsStore,
            userId,
            workspaceId,
            dataSourceId,
            viewId,
          );
          sendJsonBody(response, 200, serializeDatabaseViewJson(view));
          return;
        }
        if (method === 'PUT') {
          const body = await readJsonObject(request);
          const updateView = databaseRowsStore.updateView;
          if (!updateView) throw new Error('database views unsupported');
          const updated = await updateView.call(
            databaseRowsStore,
            userId,
            workspaceId,
            dataSourceId,
            viewId,
            body,
          );
          sendJsonBody(response, 200, serializeDatabaseViewJson(updated));
          return;
        }
        request.resume();
        const deleteView = databaseRowsStore.deleteView;
        if (!deleteView) throw new Error('database views unsupported');
        await deleteView.call(databaseRowsStore, userId, workspaceId, dataSourceId, viewId);
        response.statusCode = 204;
        response.setHeader('cache-control', 'no-store');
        response.end();
        return;
      }

      if (route.shape === 'dataSourceProperties') {
        const workspaceId = decodeRouteParam(route.param ?? '', 'invalid_workspace_id');
        const dataSourceId = decodeRouteParam(route.secondParam ?? '', 'invalid_data_source_id');
        if (method === 'GET') {
          request.resume();
          const listFn = databaseRowsStore.listDataSourceProperties;
          if (!listFn) throw new NotNoteError('data_source_not_found', 'Not found');
          const list = await listFn.call(databaseRowsStore, userId, workspaceId, dataSourceId);
          sendJson(response, 200, { properties: list });
          return;
        }
        const body = await readJsonObject(request);
        const addProperty = databaseRowsStore.addProperty;
        if (!addProperty) throw new NotNoteError('data_source_not_found', 'Not found');
        const created = await addProperty.call(
          databaseRowsStore,
          userId,
          workspaceId,
          dataSourceId,
          body,
        );
        sendJson(response, 201, created);
        return;
      }

      if (route.shape === 'dataSourcePropertiesOrder') {
        const workspaceId = decodeRouteParam(route.param ?? '', 'invalid_workspace_id');
        const dataSourceId = decodeRouteParam(route.secondParam ?? '', 'invalid_data_source_id');
        const body = await readJsonObject(request, undefined, undefined, undefined, 'invalid_body');
        const reorderProperties = databaseRowsStore.reorderProperties;
        if (!reorderProperties) throw new NotNoteError('data_source_not_found', 'Not found');
        const properties = await reorderProperties.call(
          databaseRowsStore,
          userId,
          workspaceId,
          dataSourceId,
          body,
        );
        sendJson(response, 200, { properties });
        return;
      }

      if (route.shape === 'dataSourceProperty') {
        const workspaceId = decodeRouteParam(route.param ?? '', 'invalid_workspace_id');
        const dataSourceId = decodeRouteParam(route.secondParam ?? '', 'invalid_data_source_id');
        const propertyName = decodePathSegment(route.thirdParam ?? '');
        if (method === 'DELETE') {
          request.resume();
          const deleteProperty = databaseRowsStore.deleteProperty;
          if (!deleteProperty) throw new NotNoteError('property_not_found', 'Property not found');
          await deleteProperty.call(
            databaseRowsStore,
            userId,
            workspaceId,
            dataSourceId,
            propertyName,
          );
          response.statusCode = 204;
          response.setHeader('cache-control', 'no-store');
          response.end();
          return;
        }
        const malformed = method === 'PUT' ? 'invalid_body' : 'invalid_json';
        const limits = [undefined, undefined, undefined] as const;
        const body = await readJsonObject(request, ...limits, 'invalid_body', malformed);
        if (method === 'PUT') {
          const change = databaseRowsStore.updatePropertyConfig;
          if (!change) throw new NotNoteError('property_not_found', 'Property not found');
          const target = [userId, workspaceId, dataSourceId, propertyName] as const;
          sendJson(response, 200, await change.call(databaseRowsStore, ...target, body));
          return;
        }
        const renameProperty = databaseRowsStore.renameProperty;
        if (!renameProperty) throw new NotNoteError('property_not_found', 'Property not found');
        const { name, type, position, config } = await renameProperty.call(
          databaseRowsStore,
          userId,
          workspaceId,
          dataSourceId,
          propertyName,
          body,
        );
        sendJson(response, 200, { name, type, position, config });
        return;
      }

      if (route.shape === 'dataSourceRow') {
        const workspaceId = decodeRouteParam(route.param ?? '', 'invalid_workspace_id');
        const dataSourceId = decodeRouteParam(route.secondParam ?? '', 'invalid_data_source_id');
        const rowId = decodeRouteParam(route.thirdParam ?? '', 'invalid_body');
        if (method === 'DELETE') {
          request.resume();
          const deleteRow = databaseRowsStore.deleteRow;
          if (!deleteRow) throw new NotNoteError('row_not_found', 'Row not found');
          await deleteRow.call(databaseRowsStore, userId, workspaceId, dataSourceId, rowId);
          response.statusCode = 204;
          response.setHeader('cache-control', 'no-store');
          response.end();
          return;
        }
        if (method === 'GET') {
          request.resume();
          const getRow = databaseRowsStore.getRow;
          if (!getRow) throw new NotNoteError('row_not_found', 'Row not found');
          const row = await getRow.call(
            databaseRowsStore,
            userId,
            workspaceId,
            dataSourceId,
            rowId,
          );
          sendJson(response, 200, row);
          return;
        }
        const body = await readJsonObject(request);
        const updateRow = databaseRowsStore.updateRow;
        if (!updateRow) throw new NotNoteError('row_not_found', 'Row not found');
        const updated = await updateRow.call(
          databaseRowsStore,
          userId,
          workspaceId,
          dataSourceId,
          rowId,
          body,
        );
        sendJson(response, 200, updated);
        return;
      }

      if (route.shape === 'rowDuplicate') {
        const workspaceId = decodeRouteParam(route.param ?? '', 'invalid_workspace_id');
        const dataSourceId = decodeRouteParam(route.secondParam ?? '', 'invalid_data_source_id');
        const rowId = decodeRouteParam(route.thirdParam ?? '', 'invalid_body');
        const body = await readJsonObject(
          request,
          undefined,
          'invalid_body',
          undefined,
          'invalid_body',
          'invalid_body',
          true,
        );
        const duplicateRow = databaseRowsStore.duplicateRow;
        if (!duplicateRow) throw new NotNoteError('row_not_found', 'Row not found');
        const created = await duplicateRow.call(
          databaseRowsStore,
          userId,
          workspaceId,
          dataSourceId,
          rowId,
          body,
        );
        sendJson(response, 201, created);
        return;
      }

      if (route.shape === 'import-synthetic') {
        const workspaceId = decodeRouteParam(route.param ?? '', 'invalid_workspace_id');
        const body = await readJsonObject(request);
        const fixtureId = parseSyntheticImportBody(body);
        const result = await syntheticImportService.importSynthetic(userId, workspaceId, fixtureId);
        sendJson(response, 201, result);
        return;
      }

      if (route.shape === 'pageGrants') {
        const workspaceId = decodeRouteParam(route.param ?? '', 'invalid_workspace_id');
        const pageId = decodeRouteParam(route.secondParam ?? '', 'invalid_page_id');
        request.resume();
        if (store.listPageGrants === undefined)
          throw new NotNoteError('page_not_found', 'Page not found');
        const grants = await store.listPageGrants(userId, workspaceId, pageId);
        const groupGrants =
          store.listPageGroupGrants === undefined
            ? []
            : await store.listPageGroupGrants(userId, workspaceId, pageId);
        sendJson(response, 200, { grants: [...grants], groupGrants: [...groupGrants] });
        return;
      }

      if (route.shape === 'pageGrant') {
        const workspaceId = decodeRouteParam(route.param ?? '', 'invalid_workspace_id');
        const pageId = decodeRouteParam(route.secondParam ?? '', 'invalid_page_id');
        const targetUserId = decodeRouteParam(route.thirdParam ?? '', 'invalid_body');
        if (method === 'DELETE') {
          request.resume();
          if (store.deletePageGrant === undefined)
            throw new NotNoteError('page_not_found', 'Page not found');
          await store.deletePageGrant(userId, workspaceId, pageId, targetUserId);
          response.statusCode = 204;
          response.setHeader('cache-control', 'no-store');
          response.end();
          return;
        }
        const body = await readJsonObject(request);
        const level: unknown = body['level'];
        if (!isAccessLevel(level)) throw new NotNoteError('invalid_body', 'Invalid grant level');
        if (store.putPageGrant === undefined)
          throw new NotNoteError('page_not_found', 'Page not found');
        const granted = await store.putPageGrant(userId, workspaceId, pageId, targetUserId, level);
        sendJson(response, 200, granted);
        return;
      }

      if (route.shape === 'pageGroupGrant') {
        const workspaceId = decodeRouteParam(route.param ?? '', 'invalid_workspace_id');
        const pageId = decodeRouteParam(route.secondParam ?? '', 'invalid_page_id');
        const groupId = decodeRouteParam(route.thirdParam ?? '', 'invalid_body');
        if (method === 'DELETE') {
          request.resume();
          if (store.deletePageGroupGrant === undefined)
            throw new NotNoteError('page_not_found', 'Page not found');
          await store.deletePageGroupGrant(userId, workspaceId, pageId, groupId);
          sendNoContent(response);
          return;
        }
        const body = await readJsonObject(request);
        const level: unknown = body['level'];
        if (
          !isPlainObject(body) ||
          Object.keys(body).length !== 1 ||
          !Object.hasOwn(body, 'level') ||
          !isAccessLevel(level)
        ) {
          throw new NotNoteError('invalid_body', 'Body must be an object with only a valid level');
        }
        if (store.putPageGroupGrant === undefined)
          throw new NotNoteError('page_not_found', 'Page not found');
        const granted = await store.putPageGroupGrant(userId, workspaceId, pageId, groupId, level);
        sendJson(response, 200, granted);
        return;
      }

      if (route.comments !== undefined) {
        const reply = await answerCommentRoute(store.comments, route.comments, {
          userId,
          method,
          searchParams: new URL(request.url ?? '/', 'http://localhost').searchParams,
          decodeId: decodeRouteParam,
          readBody: () => readJsonObject(request),
          ignoreBody: () => request.resume(),
        });
        if (reply.status === 204) sendNoContent(response);
        else sendJson(response, reply.status, reply.json);
        return;
      }

      if (route.shape === 'workspaceTrash') {
        request.resume();
        const workspaceId = decodeRouteParam(route.param ?? '', 'invalid_workspace_id');
        if (store.listTrash === undefined)
          throw new NotNoteError('workspace_not_found', 'Workspace not found');
        sendJson(response, 200, { pages: await store.listTrash(userId, workspaceId) });
        return;
      }

      if (route.shape === 'workspaceTrashEmpty') {
        request.resume();
        const workspaceId = decodeRouteParam(route.param ?? '', 'invalid_workspace_id');
        if (store.emptyTrash === undefined)
          throw new NotNoteError('workspace_not_found', 'Workspace not found');
        sendJson(response, 200, await store.emptyTrash(userId, workspaceId));
        return;
      }

      if (route.shape === 'favorites') {
        request.resume();
        const workspaceId = decodeRouteParam(route.param ?? '', 'invalid_workspace_id');
        if (store.listFavorites === undefined)
          throw new NotNoteError('workspace_not_found', 'Workspace not found');
        sendJson(response, 200, { favorites: await store.listFavorites(userId, workspaceId) });
        return;
      }

      if (route.shape === 'favorite') {
        // Neither method takes a body.
        request.resume();
        const workspaceId = decodeRouteParam(route.param ?? '', 'invalid_workspace_id');
        const favoriteId = decodeRouteParam(route.secondParam ?? '', 'invalid_page_id');
        if (store.addFavorite === undefined || store.removeFavorite === undefined)
          throw new NotNoteError('page_not_found', 'Page not found');
        if (method === 'PUT') await store.addFavorite(userId, workspaceId, favoriteId);
        else await store.removeFavorite(userId, workspaceId, favoriteId);
        sendNoContent(response);
        return;
      }

      if (route.shape === 'favoritesOrder') {
        const workspaceId = decodeRouteParam(route.param ?? '', 'invalid_workspace_id');
        const body = await readJsonObject(request);
        if (store.reorderFavorites === undefined)
          throw new NotNoteError('workspace_not_found', 'Workspace not found');
        const favorites = await store.reorderFavorites(userId, workspaceId, body);
        sendJson(response, 200, { favorites });
        return;
      }

      const pageId = decodeRouteParam(route.param ?? '', 'invalid_page_id');
      if (route.shape === 'pageTrash') {
        request.resume();
        if (store.trashPage === undefined)
          throw new NotNoteError('page_not_found', 'Page not found');
        await store.trashPage(userId, pageId);
        sendNoContent(response);
        return;
      }

      if (route.shape === 'pageRestore') {
        request.resume();
        if (store.restorePage === undefined)
          throw new NotNoteError('page_not_found', 'Page not found');
        sendJson(response, 200, await store.restorePage(userId, pageId));
        return;
      }

      if (method === 'DELETE') {
        request.resume();
        const searchParams = new URL(request.url ?? '/', 'http://localhost').searchParams;
        if (parsePermanent(searchParams)) {
          if (store.deleteTrashedPage === undefined)
            throw new NotNoteError('page_not_found', 'Page not found');
          await store.deleteTrashedPage(userId, pageId);
        } else {
          await store.deletePage(userId, pageId);
        }
        sendNoContent(response);
        return;
      }
      const body = await readJsonObject(request);
      const updated = await store.updatePage(userId, pageId, parseUpdatePageBody(body));
      sendJson(response, 200, updated);
      return;
    }

    if (
      corsOrigin !== undefined &&
      request.method === 'OPTIONS' &&
      request.headers.origin === corsOrigin &&
      (request.headers['access-control-request-method'] === 'GET' ||
        request.headers['access-control-request-method'] === 'HEAD')
    ) {
      response.statusCode = 204;
      response.setHeader('access-control-allow-methods', 'GET, HEAD');
      response.setHeader('access-control-allow-headers', 'authorization, content-type');
      response.setHeader('content-length', '0');
      response.end();
      return;
    }

    if (request.method !== 'GET' && request.method !== 'HEAD') {
      response.statusCode = 405;
      response.setHeader('allow', 'GET, HEAD');
      response.end();
      return;
    }

    const body = JSON.stringify(health());
    response.setHeader('content-type', 'application/json');
    response.setHeader('cache-control', 'no-store');
    response.setHeader('content-length', Buffer.byteLength(body));
    response.end(body);
  }

  return server;
}

export function formatHostAndPort(host: string, port: number): string {
  return isIPv6(host) ? `[${host}]:${port}` : `${host}:${port}`;
}

export async function runServer(options: RunServerOptions): Promise<number> {
  const { env, signals, stdout, stderr, stopLimitMs = STOP_LIMIT_MS } = options;

  let settings: ServerSettings;
  let workspaceIds: readonly string[];
  let fileSettings: FileSettings;
  let authSettings: AuthSettings;
  try {
    settings = readSettings(env);
    fileSettings = readFileSettings(env);
    workspaceIds = readWorkspaceIds(env);
    authSettings = readAuthSettings(env);
  } catch (error) {
    if (!(error instanceof NotNoteError)) {
      throw error;
    }
    stderr.write(`${error.message}\n`);
    return 1;
  }

  const ownedPools: Pool[] = [];
  let store: WorkspacePageStore;
  let pageUpdatesStore: PageUpdatesStore;
  let pageVersionsStore: PageVersionsStore;
  let databaseRowsStore: DatabaseRowsStore;
  let personalTokenStore: PersonalTokenStore;
  let syntheticImportService = options.syntheticImportService;
  let files: PageFiles | undefined;
  let startCleanup: (() => () => Promise<void>) | undefined;
  const databaseUrl = env['DATABASE_URL'];
  if (options.store !== undefined) {
    store = options.store;
    databaseRowsStore = options.databaseRowsStore ?? inMemoryRowsFor(store);
    pageUpdatesStore =
      options.pageUpdatesStore ?? createInMemoryUpdatesForWorkspaceStore(store, databaseRowsStore);
    pageVersionsStore =
      options.pageVersionsStore ??
      createInMemoryVersionsForWorkspaceStore(store, databaseRowsStore);
    personalTokenStore = options.personalTokenStore ?? createInMemoryPersonalTokenStore();
  } else if (typeof databaseUrl === 'string' && databaseUrl.trim() !== '') {
    const adminUrlRaw = env['DATABASE_ADMIN_URL'];
    const adminDatabaseUrl =
      typeof adminUrlRaw === 'string' && adminUrlRaw.trim() !== ''
        ? adminUrlRaw
        : DEFAULT_ADMIN_DATABASE_URL;
    const createPool =
      options.createPool ??
      ((config: { connectionString: string; connectionTimeoutMillis: number }) => new Pool(config));
    const pool = createPool({
      connectionString: databaseUrl,
      connectionTimeoutMillis: POOL_CONNECTION_TIMEOUT_MS,
    });
    const adminPool = createPool({
      connectionString: adminDatabaseUrl,
      connectionTimeoutMillis: POOL_CONNECTION_TIMEOUT_MS,
    });
    for (const owned of [pool, adminPool]) {
      owned.on('error', () => {
        stderr.write('PostgreSQL pool error\n');
      });
      ownedPools.push(owned);
    }
    store = createPostgresWorkspacePageStore({ pool, adminPool, workspaceIds });
    pageUpdatesStore = options.pageUpdatesStore ?? createPostgresPageUpdatesStore({ pool });
    pageVersionsStore = options.pageVersionsStore ?? createPostgresPageVersionsStore({ pool });
    databaseRowsStore = options.databaseRowsStore ?? createPostgresDatabaseRowsStore({ pool });
    personalTokenStore =
      options.personalTokenStore ?? createPostgresPersonalTokenStore({ adminPool });
    syntheticImportService =
      options.syntheticImportService ?? createPostgresSyntheticImportService({ pool });
    const { storage: s3, maxBytes, cleanupSeconds } = fileSettings;
    if (s3 !== undefined) {
      const storage = createS3Storage(s3);
      const onError = (error: unknown): void => {
        stderr.write(`File storage: ${error instanceof Error ? error.message : 'unknown error'}\n`);
      };
      const filesStore = createPostgresPageFilesStore({ pool });
      files = createPageFiles({ store: filesStore, storage, maxBytes, onStorageError: onError });
      startCleanup = () =>
        startFileCleanup({ pool, adminPool, storage, onError }, cleanupSeconds * 1_000);
    }
  } else {
    store = createInMemoryWorkspacePageStore();
    databaseRowsStore = options.databaseRowsStore ?? inMemoryRowsFor(store);
    pageUpdatesStore =
      options.pageUpdatesStore ?? createInMemoryUpdatesForWorkspaceStore(store, databaseRowsStore);
    pageVersionsStore =
      options.pageVersionsStore ??
      createInMemoryVersionsForWorkspaceStore(store, databaseRowsStore);
    personalTokenStore = options.personalTokenStore ?? createInMemoryPersonalTokenStore();
  }

  const server = createApiServer({
    ...(settings.corsOrigin === undefined ? {} : { corsOrigin: settings.corsOrigin }),
    store,
    auth: authSettings,
    pageUpdatesStore,
    pageVersionsStore,
    databaseRowsStore,
    personalTokenStore,
    ...(syntheticImportService === undefined ? {} : { syntheticImportService }),
    ...(files === undefined ? {} : { files }),
  });
  try {
    await listen(server, settings);
  } catch (error) {
    await Promise.all(ownedPools.map((owned) => owned.end().catch(() => undefined)));
    if (!hasErrorCode(error)) {
      throw error;
    }
    const target = formatHostAndPort(settings.host, settings.port);
    stderr.write(`Cannot listen on ${target}: ${error.code}\n`);
    return 1;
  }

  const stopCleanup = startCleanup?.();
  const stopped = stopOnSignal(server, signals, stopLimitMs);
  stdout.write(`Listening on http://${boundHostAndPort(server)}\n`);
  await stopped;
  await stopCleanup?.();
  if (ownedPools.length > 0) {
    const outcomes = await Promise.all(
      ownedPools.map((owned) => closePoolWithinLimit(owned, stopLimitMs)),
    );
    if (outcomes.includes('timed_out')) {
      stderr.write('PostgreSQL pool close timed out\n');
      return 1;
    }
    if (outcomes.includes('failed')) {
      stderr.write('Failed to close PostgreSQL pool\n');
      return 1;
    }
  }
  return 0;
}

interface PoolTeardownStream {
  readonly closed?: boolean;
  destroy(): void;
  on?(event: 'error', listener: (error: unknown) => void): unknown;
  once?(event: 'close', listener: () => void): unknown;
}

function closePoolWithinLimit(
  pool: Pool,
  limitMs: number,
): Promise<'closed' | 'failed' | 'timed_out'> {
  return new Promise((resolve) => {
    let settled = false;
    let timedOut = false;
    let graceTimer: ReturnType<typeof setTimeout> | undefined;
    const graceMs = Math.max(25, Math.min(POOL_CLOSE_GRACE_MAX_MS, limitMs));
    const finish = (outcome: 'closed' | 'failed' | 'timed_out') => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      if (graceTimer !== undefined) {
        clearTimeout(graceTimer);
      }
      resolve(outcome);
    };
    let endPromise: Promise<void>;
    const timer = setTimeout(() => {
      timedOut = true;
      const socketsClosed = destroyActivePoolSockets(pool);
      graceTimer = setTimeout(() => finish('timed_out'), graceMs);
      void Promise.allSettled([endPromise, ...socketsClosed]).then(() => {
        if (timedOut) {
          finish('timed_out');
        }
      });
    }, limitMs);
    endPromise = Promise.resolve()
      .then(() => pool.end())
      .then(
        () => finish(timedOut ? 'timed_out' : 'closed'),
        () => finish(timedOut ? 'timed_out' : 'failed'),
      );
  });
}

function destroyActivePoolSockets(pool: Pool): Promise<void>[] {
  const internal = pool as unknown as {
    readonly _clients?: Iterable<{
      on?(event: 'error', listener: (error: unknown) => void): unknown;
      readonly connection?: { readonly stream?: PoolTeardownStream };
    }>;
  };
  const closedPromises: Promise<void>[] = [];
  for (const client of internal._clients ?? []) {
    try {
      // Connecting and checked-out pg clients can emit transport errors while their
      // socket is torn down; swallow them so shutdown never raises uncaught errors.
      client.on?.('error', () => undefined);
      const stream = client.connection?.stream;
      if (stream === undefined) {
        continue;
      }
      if (stream.closed === true) {
        continue;
      }
      const once = stream.once;
      if (typeof once === 'function') {
        closedPromises.push(
          new Promise<void>((resolve) => {
            once.call(stream, 'close', () => resolve());
          }),
        );
      }
      stream.on?.('error', () => undefined);
      stream.destroy();
    } catch {
      // Best-effort socket teardown during bounded shutdown.
    }
  }
  return closedPromises;
}

function listen(server: Server, settings: ServerSettings): Promise<void> {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen({ host: settings.host, port: settings.port }, () => {
      server.off('error', reject);
      resolve();
    });
  });
}

function stopOnSignal(server: Server, signals: SignalSource, limitMs: number): Promise<void> {
  return new Promise((resolve) => {
    const stop = () => {
      for (const signal of STOP_SIGNALS) {
        signals.off(signal, stop);
      }
      const timer = setTimeout(() => server.closeAllConnections(), limitMs);
      server.close(() => {
        clearTimeout(timer);
        resolve();
      });
    };

    for (const signal of STOP_SIGNALS) {
      signals.on(signal, stop);
    }
  });
}

function boundHostAndPort(server: Server): string {
  const address = server.address();
  if (address === null || typeof address === 'string') {
    throw new NotNoteError('unexpected_address', 'Server is not bound to a host and port');
  }
  return formatHostAndPort(address.address, address.port);
}

function hasErrorCode(error: unknown): error is Error & { readonly code: string } {
  return error instanceof Error && 'code' in error && typeof error.code === 'string';
}
