import type { PropertyType } from '../index.js';
import { ARITHMETIC, COMPARISONS, FUNCTIONS, NOT, TEXT_PLUS } from './functions.js';
import type { FunctionSpec } from './functions.js';
import type { FormulaAst, FormulaNode } from './parse.js';
import { TYPE_LABELS, UNIT_MESSAGE, isDateUnit } from './values.js';
import type { FormulaType } from './values.js';

export interface FormulaColumn {
  /** The key of the value in the row. */
  readonly id: string;
  /** The name in `prop("Name")`. It must match exactly. */
  readonly name: string;
  readonly type: PropertyType;
}

export interface FormulaIssue {
  /** The offset in the source, from 0. */
  readonly position: number;
  readonly message: string;
}

interface StepBase {
  readonly position: number;
  readonly type: FormulaType;
  readonly args: readonly PlanStep[];
}

/** One node that is ready to run. `choose` has the arguments of `ifs`, and `if` is the same. */
export type PlanStep = StepBase &
  (
    | { readonly kind: 'literal'; readonly value: number | string | boolean }
    | { readonly kind: 'column'; readonly column: FormulaColumn }
    | { readonly kind: 'choose' | 'and' | 'or' }
    | { readonly kind: 'call'; readonly spec: FunctionSpec; readonly types: readonly FormulaType[] }
  );

/** A formula that `evaluateFormula` can run. `type` is the type of its result. */
export interface CheckedFormula {
  readonly ok: true;
  readonly type: FormulaType;
  readonly root: PlanStep;
}

export type FormulaCheck =
  CheckedFormula | { readonly ok: false; readonly errors: readonly FormulaIssue[] };

/** The names of all functions, for help texts and completion. */
export const FORMULA_FUNCTION_NAMES: readonly string[] = ['if', 'ifs', ...FUNCTIONS.keys()].sort();

const COLUMN_TYPES: ReadonlyMap<PropertyType, FormulaType> = new Map([
  ['title', 'text'],
  ['text', 'text'],
  ['select', 'text'],
  ['status', 'text'],
  ['url', 'text'],
  ['email', 'text'],
  ['phone', 'text'],
  ['number', 'number'],
  ['checkbox', 'checkbox'],
  ['date', 'date'],
  ['created_time', 'date'],
  ['last_edited_time', 'date'],
  ['multi_select', 'text_list'],
]);

const SYMBOLS: ReadonlyMap<string, string> = new Map([['negate', '-']]);

function describe(types: readonly FormulaType[]): string {
  return types.map((type) => TYPE_LABELS[type]).join(' or ');
}

function countOf(count: number): string {
  return count === 1 ? '1 value' : `${count} values`;
}

/** Finds the types of all nodes in one loop. A node with an error has no step. */
class Checker {
  readonly errors: FormulaIssue[] = [];
  private readonly steps: (PlanStep | undefined)[] = [];
  private readonly columns = new Map<string, FormulaColumn[]>();

  constructor(
    private readonly ast: FormulaAst,
    columns: readonly FormulaColumn[],
  ) {
    for (const column of columns) {
      const same = this.columns.get(column.name);
      if (same === undefined) this.columns.set(column.name, [column]);
      else same.push(column);
    }
  }

  run(): PlanStep | undefined {
    for (const node of this.ast.nodes) this.steps.push(this.check(node));
    return this.steps.at(-1);
  }

  private fail(position: number, message: string): undefined {
    this.errors.push({ position, message });
    return undefined;
  }

  private check(node: FormulaNode): PlanStep | undefined {
    const { kind, position } = node;
    if (kind === 'literal') {
      const { value } = node;
      const type =
        typeof value === 'number' ? 'number' : typeof value === 'string' ? 'text' : 'checkbox';
      return { kind, position, type, args: [], value };
    }
    if (kind === 'column') return this.checkColumn(position, node.name);
    const args = node.args.map((index) => this.steps[index]);
    if (kind === 'operator') return this.checkOperator(position, node.name, args);
    const name = node.name.toLowerCase();
    if (name === 'if' || name === 'ifs') return this.checkChoice(position, name, args);
    const spec = FUNCTIONS.get(name);
    return spec === undefined
      ? this.fail(position, `There is no function "${node.name.slice(0, 40)}".`)
      : this.checkCall(position, node.name, spec, args);
  }

  private checkColumn(position: number, name: string): PlanStep | undefined {
    const [column, second] = this.columns.get(name) ?? [];
    const label = `"${name.slice(0, 200)}"`;
    if (column === undefined) return this.fail(position, `There is no column ${label}.`);
    if (second !== undefined) {
      return this.fail(position, `More than one column has the name ${label}. Rename one of them.`);
    }
    const type = COLUMN_TYPES.get(column.type);
    return type === undefined
      ? this.fail(position, `A formula cannot use the column ${label} because of its type.`)
      : { kind: 'column', position, type, args: [], column };
  }

  private checkOperator(
    position: number,
    name: string,
    args: readonly (PlanStep | undefined)[],
  ): PlanStep | undefined {
    if (name === 'not') return this.checkCall(position, name, NOT, args);
    if (name === 'and' || name === 'or') {
      const known = this.expectTypes(name, [['checkbox']], args);
      return known && { kind: name, position, type: 'checkbox', args: known };
    }
    const [left, right] = args;
    const comparison = COMPARISONS.get(name);
    if (comparison !== undefined) {
      const step = this.checkCall(position, name, comparison, args);
      if (step === undefined || left?.type === right?.type) return step;
      return this.failMixed(position, name, left, right, 'Both sides must have the same type.');
    }
    if (name === '+' && (left?.type === 'text' || right?.type === 'text')) {
      if (left === undefined || right === undefined) return undefined;
      if (left.type === right.type) return this.checkCall(position, name, TEXT_PLUS, args);
      return this.failMixed(position, name, left, right, 'Use format() to make text of a value.');
    }
    const spec = ARITHMETIC.get(name);
    return spec && this.checkCall(position, SYMBOLS.get(name) ?? name, spec, args);
  }

  private failMixed(
    position: number,
    name: string,
    left: PlanStep | undefined,
    right: PlanStep | undefined,
    advice: string,
  ): undefined {
    const types = [left, right].flatMap((side) => (side ? [TYPE_LABELS[side.type]] : []));
    return this.fail(position, `"${name}" cannot be used with ${types.join(' and ')}. ${advice}`);
  }

  private checkChoice(
    position: number,
    name: 'if' | 'ifs',
    args: readonly (PlanStep | undefined)[],
  ): PlanStep | undefined {
    if (name === 'if' ? args.length !== 3 : args.length < 3 || args.length % 2 === 0) {
      const rule =
        name === 'if'
          ? '"if" needs a condition and two results.'
          : '"ifs" needs pairs of a condition and a result, and one more result at the end.';
      return this.fail(position, rule);
    }
    const last = args.length - 1;
    const isCondition = (index: number): boolean => index % 2 === 0 && index < last;
    const conditions = this.expectTypes(
      name,
      [['checkbox']],
      args.filter((_arg, index) => isCondition(index)),
    );
    const results = args.filter((_arg, index) => !isCondition(index));
    const first = results.find((result) => result !== undefined);
    const other = results.find((result) => result !== undefined && result.type !== first?.type);
    if (first !== undefined && other !== undefined) {
      const types = `${TYPE_LABELS[first.type]} and ${TYPE_LABELS[other.type]}`;
      return this.fail(other.position, `All results must have the same type, not ${types}.`);
    }
    const known = args.filter((arg) => arg !== undefined);
    if (conditions === undefined || first === undefined || known.length < args.length) {
      return undefined;
    }
    return { kind: 'choose', position, type: first.type, args: known };
  }

  private checkCall(
    position: number,
    name: string,
    spec: FunctionSpec,
    args: readonly (PlanStep | undefined)[],
  ): PlanStep | undefined {
    const most = spec.params.length;
    const least = most - spec.optional;
    if (args.length < least || (args.length > most && !spec.repeats)) {
      const range = spec.repeats
        ? `at least ${countOf(least)}`
        : least === most
          ? countOf(most)
          : `${least} or ${countOf(most)}`;
      return this.fail(position, `"${name}" needs ${range}, not ${args.length}.`);
    }
    const known = this.expectTypes(name, spec.params, args);
    if (known === undefined) return undefined;
    const unit = spec.unit ? known.at(-1) : undefined;
    if (unit?.kind === 'literal' && !isDateUnit(String(unit.value))) {
      return this.fail(unit.position, UNIT_MESSAGE);
    }
    const types = known.map((arg) => arg.type);
    return { kind: 'call', position, type: spec.returns, args: known, spec, types };
  }

  /** The last entry of `params` is also for all later arguments. */
  private expectTypes(
    name: string,
    params: readonly (readonly FormulaType[])[],
    args: readonly (PlanStep | undefined)[],
  ): readonly PlanStep[] | undefined {
    const known: PlanStep[] = [];
    args.forEach((arg, index) => {
      const allowed = params[index] ?? params.at(-1) ?? [];
      if (arg === undefined) return;
      if (allowed.includes(arg.type)) known.push(arg);
      else {
        const found = TYPE_LABELS[arg.type];
        this.fail(arg.position, `"${name}" needs ${describe(allowed)} here, not ${found}.`);
      }
    });
    return known.length === args.length ? known : undefined;
  }
}

/** Checks names, numbers of arguments and types. A formula that passes has no type error later. */
export function checkFormula(ast: FormulaAst, columns: readonly FormulaColumn[]): FormulaCheck {
  const checker = new Checker(ast, columns);
  const root = checker.run();
  if (root !== undefined && checker.errors.length === 0) return { ok: true, type: root.type, root };
  return { ok: false, errors: checker.errors.sort((a, b) => a.position - b.position) };
}
