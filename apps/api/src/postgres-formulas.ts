import type { PoolClient } from 'pg';
import { hasFormulaColumns, readFormulaConfig } from './database-rows.js';
import type { DatabaseRowDto } from './database-rows.js';
import { formulaUses, renameInFormula, withFormulaValues } from './formulas.js';
import { writeConfig } from './postgres-property-config.js';

/** `now()` is the start of the transaction, like the times of the rows that it writes. */
export const FORMULAS_SQL =
  "SELECT name, config, now() AS now FROM properties WHERE workspace_id = $1 AND data_source_id = $2 AND type = 'formula'";

type FormulaRow = { name: string; config: unknown; now: Date };
type Source = readonly [ws: string, ds: string];

async function storedFormulas(client: PoolClient, [ws, ds]: Source): Promise<FormulaRow[]> {
  return (await client.query<FormulaRow>(FORMULAS_SQL, [ws, ds])).rows;
}

/**
 * Adds the value of every formula column. Without such a column or a row, this costs no query. `types`
 * must be read before the rows: if a column gets a new name in between, its formulas do not fit `types`
 * and have an error value, instead of a result without the values of the column.
 */
export async function withFormulas(
  client: PoolClient,
  source: Source,
  types: ReadonlyMap<string, string>,
  rows: readonly DatabaseRowDto[],
): Promise<DatabaseRowDto[]> {
  if (rows.length === 0 || !hasFormulaColumns(types)) return [...rows];
  const found = await storedFormulas(client, source);
  const configs = new Map(found.map(({ name, config }) => [name, config]));
  const now = found[0]?.now ?? new Date();
  return withFormulaValues(rows, types, configs, now.toISOString());
}

/** Must run under the locks of a rename and before the column itself gets its new name. */
export async function renameInFormulas(
  client: PoolClient,
  source: Source,
  from: string,
  to: string,
): Promise<void> {
  for (const { name, config } of await storedFormulas(client, source)) {
    const formula = readFormulaConfig(config);
    if (formula === undefined) continue;
    const expression = renameInFormula(formula.expression, from, to);
    if (expression !== formula.expression)
      await writeConfig(client, [...source, name], { expression });
  }
}

/** Whether another column is a formula that uses this one. */
export async function isUsedByFormula(
  client: PoolClient,
  source: Source,
  name: string,
): Promise<boolean> {
  const formulas = await storedFormulas(client, source);
  return formulas.some((column) => column.name !== name && formulaUses(column.config, name));
}
