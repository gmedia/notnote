import { ApiClientError, formatRequestError } from './api.js';
import type {
  DatabaseClient,
  DatabasePropertyDto,
  DatabaseRowDto,
  RowValues,
} from './database-client.js';
import {
  colorNewOptions,
  isOptionType,
  optionValueLabels,
  propertyOptions,
} from './property-config.js';

type ColorSyncClient = Pick<DatabaseClient, 'updateRow' | 'listDatabases' | 'updatePropertyConfig'>;

function changedOptions(
  before: readonly { readonly name: string; readonly color: string }[],
  after: readonly { readonly name: string; readonly color: string }[],
): boolean {
  if (before.length !== after.length) return true;
  return after.some(
    (option, index) => option.name !== before[index]?.name || option.color !== before[index]?.color,
  );
}

function newOptionLabels(
  values: RowValues,
  properties: readonly DatabasePropertyDto[],
): ReadonlyMap<string, readonly string[]> {
  const found = new Map<string, readonly string[]>();
  for (const [columnName, value] of Object.entries(values)) {
    const property = properties.find((item) => item.name === columnName);
    if (property === undefined || !isOptionType(property.type)) continue;
    const known = new Set(propertyOptions(property).map((option) => option.name));
    const labels = optionValueLabels(value).filter((label) => !known.has(label));
    const unique = [...new Set(labels)];
    if (unique.length > 0) found.set(columnName, unique);
  }
  return found;
}

export interface SaveRowWithOptionsArgs {
  readonly client: ColorSyncClient;
  readonly dataSourceId: string;
  readonly rowId: string;
  readonly values: RowValues;
  readonly properties: readonly DatabasePropertyDto[];
  readonly onPropertyUpdated: (property: DatabasePropertyDto) => void;
  readonly onColorError: (message: string) => void;
}

/**
 * Saves the row first, then gives each option that was new a color of the list in turn and stores
 * it in the column config. A failure of the color leaves the saved row and reports the problem.
 */
export async function saveRowWithOptionColors(
  args: SaveRowWithOptionsArgs,
): Promise<DatabaseRowDto> {
  const { client, dataSourceId, rowId, values, properties } = args;
  const pending = new Map(newOptionLabels(values, properties));
  const updated = await client.updateRow(dataSourceId, rowId, values);
  if (pending.size === 0) return updated;
  try {
    let remaining = pending;
    for (let attempt = 0; attempt < 2 && remaining.size > 0; attempt += 1) {
      const databases = await client.listDatabases();
      const database = databases.find((item) => item.dataSourceId === dataSourceId);
      if (database === undefined) break;
      const next = new Map<string, readonly string[]>();
      for (const [columnName, names] of remaining) {
        const property = database.properties.find((item) => item.name === columnName);
        if (property === undefined || !isOptionType(property.type)) continue;
        const fresh = propertyOptions(property);
        const colored = colorNewOptions(fresh, names);
        if (!changedOptions(fresh, colored)) continue;
        try {
          const changed = await client.updatePropertyConfig(dataSourceId, columnName, {
            options: colored,
          });
          args.onPropertyUpdated(changed);
        } catch (err) {
          if (err instanceof ApiClientError && err.code === 'option_in_use' && attempt === 0) {
            next.set(columnName, names);
            continue;
          }
          throw err;
        }
      }
      remaining = next;
    }
    if (remaining.size > 0) throw new Error('The options changed while saving');
  } catch (err) {
    args.onColorError(
      `The value was saved, but its option color could not be saved: ${formatRequestError(err)}`,
    );
  }
  return updated;
}
