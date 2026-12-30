import { isListOf, isRecord } from './api-call.js';

export const DATABASE_PROPERTY_TYPES = [
  'title',
  'text',
  'number',
  'checkbox',
  'select',
  'multi_select',
  'status',
  'date',
  'url',
  'email',
  'phone',
  'created_time',
  'last_edited_time',
  'relation',
  'rollup',
  'formula',
] as const;
export type DatabasePropertyType = (typeof DATABASE_PROPERTY_TYPES)[number];

export const OPTION_COLORS = [
  'default',
  'gray',
  'brown',
  'orange',
  'yellow',
  'green',
  'blue',
  'purple',
  'pink',
  'red',
] as const;
export type OptionColor = (typeof OPTION_COLORS)[number];

export const NUMBER_FORMATS = [
  'plain',
  'integer',
  'decimal2',
  'percent',
  'idr',
  'usd',
  'eur',
] as const;
export type NumberFormat = (typeof NUMBER_FORMATS)[number];

export const RELATION_LIMITS = ['one', 'many'] as const;
export type RelationLimit = (typeof RELATION_LIMITS)[number];

export const ROLLUP_FUNCTIONS = [
  'count',
  'count_values',
  'count_unique',
  'sum',
  'average',
  'min',
  'max',
  'show_values',
  'percent_checked',
] as const;
export type RollupFunction = (typeof ROLLUP_FUNCTIONS)[number];

export interface PropertyOption {
  readonly name: string;
  readonly color: OptionColor;
}

export interface OptionsConfig {
  /** In display order. */
  readonly options: readonly PropertyOption[];
}

export interface NumberConfig {
  /** Only for the display. It changes no number. */
  readonly format: NumberFormat;
}

export interface RelationConfig {
  /** The data source whose rows can be linked. */
  readonly dataSourceId: string;
  /** How many links a row can have. Many when it is missing. */
  readonly limit?: RelationLimit;
}

export interface RollupConfig {
  /** Name of a relation property of the same data source. */
  readonly relation: string;
  /** Name of a property of the data source that the relation leads to. */
  readonly property: string;
  readonly function: RollupFunction;
}

export interface FormulaConfig {
  /** For example `prop("Price") * prop("Count")`. */
  readonly expression: string;
}

/** The config of a type without settings. */
export type EmptyPropertyConfig = Readonly<Record<string, never>>;

export interface PropertyConfigByType {
  readonly title: EmptyPropertyConfig;
  readonly text: EmptyPropertyConfig;
  readonly number: NumberConfig;
  readonly checkbox: EmptyPropertyConfig;
  readonly select: OptionsConfig;
  readonly multi_select: OptionsConfig;
  readonly status: OptionsConfig;
  readonly date: EmptyPropertyConfig;
  readonly url: EmptyPropertyConfig;
  readonly email: EmptyPropertyConfig;
  readonly phone: EmptyPropertyConfig;
  readonly created_time: EmptyPropertyConfig;
  readonly last_edited_time: EmptyPropertyConfig;
  readonly relation: RelationConfig;
  readonly rollup: RollupConfig;
  readonly formula: FormulaConfig;
}

type RequiredConfigType = 'relation' | 'rollup' | 'formula';

interface PropertyInputOf<T extends DatabasePropertyType> {
  readonly name: string;
  readonly type: T;
  readonly config?: PropertyConfigByType[T] | undefined;
}

interface ConfiguredPropertyInputOf<T extends RequiredConfigType> {
  readonly name: string;
  readonly type: T;
  readonly config: PropertyConfigByType[T];
}

/** A new property. A relation, a rollup and a formula need a `config`. */
export type DatabasePropertyInput = {
  [T in DatabasePropertyType]: T extends RequiredConfigType
    ? ConfiguredPropertyInputOf<T>
    : PropertyInputOf<T>;
}[DatabasePropertyType];

/** `{}`, which the API answers when the stored config is not valid any more. */
type InvalidConfig<Config> = { readonly [Key in keyof Config]?: undefined };

interface DatabasePropertyOf<T extends DatabasePropertyType> {
  readonly name: string;
  readonly type: T;
  readonly position: number;
  /** Missing in the answers of an older API. */
  readonly config?:
    | PropertyConfigByType[T]
    | (T extends RequiredConfigType ? InvalidConfig<PropertyConfigByType[T]> : never);
}

/** A property whose `type` also tells the type of its `config`. */
export type KnownDatabaseProperty = {
  [T in DatabasePropertyType]: DatabasePropertyOf<T>;
}[DatabasePropertyType];

/** A property of a type that is not in `DATABASE_PROPERTY_TYPES`, because the API is newer. */
export interface UnknownDatabaseProperty {
  readonly name: string;
  readonly type: string;
  readonly position: number;
  readonly config?: unknown;
}

/** Use `isKnownProperty` before a comparison of `type` to get the type of `config`. */
export type DatabaseProperty = KnownDatabaseProperty | UnknownDatabaseProperty;

export interface OptionRename {
  /** Name of a current option. */
  readonly from: string;
  /** Name of an option in `options`. */
  readonly to: string;
}

export interface OptionsConfigChange extends OptionsConfig {
  /** Changes the names in all rows and in the filters of saved views. */
  readonly renames?: readonly OptionRename[] | undefined;
  /**
   * Takes the options that are missing in `options` out of all rows, which cannot be undone. Without
   * it, the API refuses to remove an option that a row uses, with status `409`.
   */
  readonly removeFromRows?: boolean | undefined;
}

/** The complete new config. The config of a relation cannot be changed. */
export type DatabasePropertyChange =
  OptionsConfigChange | NumberConfig | RollupConfig | FormulaConfig;

/** Whether this version knows the type of the property, and with it the type of its config. */
export function isKnownProperty(property: DatabaseProperty): property is KnownDatabaseProperty {
  return isOneOf(property.type, DATABASE_PROPERTY_TYPES);
}

export function isDatabaseProperty(value: unknown): value is DatabaseProperty {
  return (
    isRecord(value) &&
    typeof value['name'] === 'string' &&
    typeof value['type'] === 'string' &&
    Number.isInteger(value['position']) &&
    (value['config'] === undefined || isConfigOf(value['type'], value['config']))
  );
}

export function isOneOf(value: unknown, known: readonly string[]): boolean {
  return typeof value === 'string' && known.includes(value);
}

function isConfigOf(type: string, config: unknown): boolean {
  if (!isOneOf(type, DATABASE_PROPERTY_TYPES)) {
    return true;
  }
  if (!isRecord(config)) {
    return false;
  }
  const isInvalid = Object.keys(config).length === 0;
  switch (type) {
    case 'select':
    case 'multi_select':
    case 'status':
      return isListOf(config['options'], isPropertyOption);
    case 'number':
      return isOneOf(config['format'], NUMBER_FORMATS);
    case 'relation':
      return isInvalid || isRelationConfig(config);
    case 'rollup':
      return isInvalid || isRollupConfig(config);
    case 'formula':
      return isInvalid || typeof config['expression'] === 'string';
    default:
      return true;
  }
}

function isPropertyOption(value: unknown): value is PropertyOption {
  return (
    isRecord(value) && typeof value['name'] === 'string' && isOneOf(value['color'], OPTION_COLORS)
  );
}

function isRelationConfig({ dataSourceId, limit }: Readonly<Record<string, unknown>>): boolean {
  return (
    typeof dataSourceId === 'string' && (limit === undefined || isOneOf(limit, RELATION_LIMITS))
  );
}

function isRollupConfig(config: Readonly<Record<string, unknown>>): boolean {
  return (
    typeof config['relation'] === 'string' &&
    typeof config['property'] === 'string' &&
    isOneOf(config['function'], ROLLUP_FUNCTIONS)
  );
}
