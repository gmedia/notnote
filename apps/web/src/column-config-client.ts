import { ApiClientError, formatRequestError } from './api.js';
import type { ApiClientIssue } from './api.js';
import { reloadColumns } from './column-order.js';
import type {
  DatabaseClient,
  DatabasePropertyConfigDto,
  DatabasePropertyDto,
} from './database-client.js';
import type { OptionRename } from './property-config.js';

export type PropertyConfigClient = Pick<DatabaseClient, 'updatePropertyConfig' | 'listDatabases'>;

export interface PropertyConfigSave {
  readonly config: DatabasePropertyConfigDto;
  readonly renames?: readonly OptionRename[];
  readonly removeFromRows?: boolean;
}

export interface ColumnConfigSave {
  readonly config: DatabasePropertyConfigDto;
  readonly renames: readonly OptionRename[];
  readonly removed: readonly string[];
  readonly removeFromRows: boolean;
}

export type PropertyConfigResult =
  | { readonly ok: true; readonly property: DatabasePropertyDto }
  | {
      readonly ok: false;
      readonly error: string;
      readonly code: string | null;
      readonly properties: readonly DatabasePropertyDto[] | null;
      readonly issues: readonly ApiClientIssue[];
    };

export async function requestPropertyConfigChange(
  client: PropertyConfigClient,
  dataSourceId: string,
  propertyName: string,
  save: PropertyConfigSave,
): Promise<PropertyConfigResult> {
  try {
    const property = await client.updatePropertyConfig(dataSourceId, propertyName, save.config, {
      ...(save.renames === undefined || save.renames.length === 0 ? {} : { renames: save.renames }),
      ...(save.removeFromRows === true ? { removeFromRows: true } : {}),
    });
    return { ok: true, property };
  } catch (err) {
    const failure = 'Column settings not saved';
    const reason = formatRequestError(err);
    const code = err instanceof ApiClientError ? err.code : null;
    const issues = err instanceof ApiClientError ? err.issues : [];
    if (err instanceof ApiClientError && err.code === 'property_not_found') {
      const reloaded = await reloadColumns(client, dataSourceId, failure, reason);
      return {
        ok: false,
        error: reloaded.error ?? `${failure}: ${reason}`,
        code,
        properties: reloaded.properties,
        issues,
      };
    }
    return { ok: false, error: `${failure}: ${reason}`, code, properties: null, issues };
  }
}
