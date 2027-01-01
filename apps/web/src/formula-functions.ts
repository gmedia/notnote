export interface FormulaFunctionHelp {
  readonly name: string;
  readonly example: string;
}

export const FORMULA_FUNCTIONS: readonly FormulaFunctionHelp[] = [
  { name: 'abs', example: 'abs(prop("Score"))' },
  { name: 'ceil', example: 'ceil(prop("Score"))' },
  { name: 'concat', example: 'concat(prop("Name"), "!")' },
  { name: 'contains', example: 'contains(prop("Name"), "a")' },
  { name: 'date', example: 'date(prop("Due"))' },
  { name: 'dateAdd', example: 'dateAdd(prop("Due"), 7, "days")' },
  { name: 'dateBetween', example: 'dateBetween(prop("End"), prop("Start"), "days")' },
  { name: 'dateSubtract', example: 'dateSubtract(prop("Due"), 1, "days")' },
  { name: 'day', example: 'day(prop("Due"))' },
  { name: 'empty', example: 'empty(prop("Notes"))' },
  { name: 'floor', example: 'floor(prop("Score"))' },
  { name: 'format', example: 'format(prop("Score"))' },
  { name: 'formatDate', example: 'formatDate(prop("Due"), "YYYY-MM-DD")' },
  { name: 'if', example: 'if(prop("Done"), "Yes", "No")' },
  { name: 'ifs', example: 'ifs(prop("Score") > 10, "High", "Low")' },
  { name: 'join', example: 'join(prop("Tags"), ", ")' },
  { name: 'length', example: 'length(prop("Name"))' },
  { name: 'lower', example: 'lower(prop("Name"))' },
  { name: 'max', example: 'max(prop("A"), prop("B"))' },
  { name: 'mean', example: 'mean(prop("A"), prop("B"))' },
  { name: 'min', example: 'min(prop("A"), prop("B"))' },
  { name: 'month', example: 'month(prop("Due"))' },
  { name: 'now', example: 'now()' },
  { name: 'replace', example: 'replace(prop("Name"), "a", "b")' },
  { name: 'replaceAll', example: 'replaceAll(prop("Name"), "a", "b")' },
  { name: 'round', example: 'round(prop("Score"), 2)' },
  { name: 'sqrt', example: 'sqrt(prop("Score"))' },
  { name: 'substring', example: 'substring(prop("Name"), 0, 3)' },
  { name: 'sum', example: 'sum(prop("A"), prop("B"))' },
  { name: 'today', example: 'today()' },
  { name: 'toNumber', example: 'toNumber(prop("Code"))' },
  { name: 'trim', example: 'trim(prop("Name"))' },
  { name: 'upper', example: 'upper(prop("Name"))' },
  { name: 'year', example: 'year(prop("Due"))' },
];

export const FORMULA_FUNCTION_NAMES: readonly string[] = FORMULA_FUNCTIONS.map(({ name }) => name);
