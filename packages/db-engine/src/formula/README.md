# Formulas

```ts
const checked = checkFormula(parseFormula('prop("Price") * 2'), columns);
if (checked.ok) evaluateFormula(checked, row.values, { now: '2026-01-31T09:00:00Z' });
```

`parseFormula` throws `FormulaSyntaxError`, a `NotNoteError` with a `position`. `checkFormula` returns the type of the result or a list of errors. A part that uses a part with an error may not be checked, so more errors can appear after the first ones are fixed. `evaluateFormula` returns a value or an error value and never throws. Positions count from 0.

## Syntax

Numbers (`1`, `.5`, `2e3`), text in double quotes with the escapes `\"`, `\\`, `\n` and `\t` (all other characters stand for themselves, also a line break), `true`, `false`, `prop("Name")`, parentheses, `name(a, b)` and `a.name(b)`, which means `name(a, b)`. The names of functions and keywords are matched without case, the names of columns exactly.

Operators from strong to weak:

| Level | Operators           | Associativity | Example                                      |
| ----- | ------------------- | ------------- | -------------------------------------------- |
| 11    | `.name()`           | left          | `-2.abs()` is `-(2.abs())`                   |
| 10    | `^`                 | right         | `2 ^ 3 ^ 2` is `2 ^ (3 ^ 2)`                 |
| 9     | `-` before a value  | prefix        | `-2 ^ 2` is `-(2 ^ 2)`                       |
| 8     | `*` `/` `%`         | left          | `8 / 4 / 2` is `(8 / 4) / 2`                 |
| 7     | `+` `-`             | left          | `5 - 2 - 1` is `(5 - 2) - 1`                 |
| 6     | `<` `<=` `>` `>=`   | left          | `1 + 1 > 1` is `(1 + 1) > 1`                 |
| 5     | `==` `!=`           | left          | `1 < 2 == true` is `(1 < 2) == true`         |
| 4     | `not`               | prefix        | `not 1 == 2` is `not (1 == 2)`               |
| 3     | `and`               | left          | `not false and false` is `(not false) and …` |
| 2     | `or`                | left          | `true or false and false` is `true or (…)`   |
| 1     | `condition ? a : b` | right         | `a ? 1 : b ? 2 : 3` is `a ? 1 : (b ? 2 : 3)` |

## Types and columns

| Type         | Columns                                                      | Missing value |
| ------------ | ------------------------------------------------------------ | ------------- |
| number       | `number`                                                     | empty         |
| text         | `title`, `text`, `select`, `status`, `url`, `email`, `phone` | empty (`""`)  |
| checkbox     | `checkbox`                                                   | `false`       |
| date         | `date`, `created_time`, `last_edited_time`                   | empty         |
| list of text | `multi_select`                                               | no items      |

Other columns cannot be used. Types are never converted silently: use `format` and `toNumber`.

## Empty values

The rule: **if a number or a date that an operator or a function needs is empty, the result is empty.** Empty text is text without characters. The exceptions are in the tables.

| Operator            | Types                                           | With an empty value                                        |
| ------------------- | ----------------------------------------------- | ---------------------------------------------------------- |
| `+`                 | two numbers, or two texts                       | number: empty. Text: the other text                        |
| `-` `*` `/` `%` `^` | numbers. `%` has the sign of the left side      | empty, also for `empty / 0`                                |
| `==` `!=`           | two values of one type, but not lists           | empty is equal only to empty                               |
| `<` `<=` `>` `>=`   | two numbers, texts (by character code) or dates | `false`                                                    |
| `and` `or` `not`    | checkboxes. The right side runs only if needed  | a missing checkbox is `false`                              |
| `? :`               | a checkbox and two results of one type          | a missing checkbox is `false`. An empty result stays empty |

| Function                                                     | Result                                                               | With an empty value                   |
| ------------------------------------------------------------ | -------------------------------------------------------------------- | ------------------------------------- |
| `if(condition, a, b)`                                        | `a` or `b`. Only the chosen one is computed                          | as `? :`                              |
| `ifs(condition, a, condition, b, …, other)`                  | the result of the first true condition, or `other`                   | as `? :`                              |
| `empty(value)`                                               | whether the value is empty. `0` and `false` are not empty            | `true`, also for a list without items |
| `length(text or list)`                                       | the number of characters (an emoji code point is one) or items       | 0                                     |
| `lower(text)` `upper(text)` `trim(text)`                     | text                                                                 | empty                                 |
| `contains(text or list, search)`                             | whether the text has this part, or the list has this item, with case | `false`, also for an empty `search`   |
| `replace(text, search, new)` `replaceAll(text, search, new)` | the first or every match replaced. All characters are plain text     | an empty `search` changes nothing     |
| `substring(text, start, end?)`                               | characters from `start` (from 0) up to but without `end`             | empty                                 |
| `concat(text, …)`                                            | all texts together                                                   | empty texts add nothing               |
| `join(list, separator)`                                      | the items with the separator between them                            | empty for a list without items        |
| `format(value)`                                              | the text of a value                                                  | empty                                 |
| `toNumber(text, number or checkbox)`                         | a number. `true` is 1. Text that is not a number is an error         | empty                                 |
| `abs(n)` `sqrt(n)`                                           | number                                                               | empty                                 |
| `round(n, decimals?)`                                        | rounded to 0 to 15 decimals, a half away from zero                   | empty                                 |
| `floor(n)` `ceil(n)`                                         | the whole number below or above                                      | empty                                 |
| `min(n, …)` `max(n, …)` `sum(n, …)` `mean(n, …)`             | number                                                               | skipped. Empty if all are empty       |
| `now()` `today()`                                            | the time of the context, or the start of that day                    | no arguments                          |
| `dateAdd(date, n, unit)` `dateSubtract(date, n, unit)`       | date. A month that is too short gives its last day                   | empty. An empty unit is an error      |
| `dateBetween(a, b, unit)`                                    | the whole units from `b` to `a`, negative if `a` is earlier          | empty. An empty unit is an error      |
| `year(d)` `month(d)` `date(d)`                               | the year, the month (1 to 12), the day of the month                  | empty                                 |
| `day(d)`                                                     | the day of the week, from 1 for Monday to 7 for Sunday               | empty                                 |
| `formatDate(d, pattern)`                                     | text                                                                 | empty                                 |

Units: `years`, `quarters`, `months`, `weeks`, `days`, `hours`, `minutes`, also without the `s`.

Tokens of `formatDate`: `YYYY`, `MMMM` (January), `MMM` (Jan), `MM`, `M`, `DD`, `D`, `dddd` (Monday), `ddd` (Mon), `HH`, `mm`, `ss`. Everything else stays as it is.

## Numbers

Numbers are 64-bit floating point. Fractions are rounded to 15 significant digits when a user can see the difference: in text, in comparisons, in `round`, `floor` and `ceil`, and in the final result. So `0.1 + 0.2` shows `0.3` and is equal to `0.3`. Between two operations nothing is rounded, so `1 / 3 * 3` is 1. Whole numbers, and all numbers from 10^15, are not rounded.

## Dates

All dates are in UTC, in the years 0 to 9999. A row has `YYYY-MM-DD` or an ISO timestamp. The text is `2026-01-31`, or `2026-01-31 09:30` if the time is not midnight. The result has an ISO timestamp.

## Errors and limits

| Code                  | When                                                                                     |
| --------------------- | ---------------------------------------------------------------------------------------- |
| `division_by_zero`    | `/` or `%` by 0, or 0 with a negative power                                              |
| `number_out_of_range` | a result beyond the range of a number                                                    |
| `invalid_argument`    | such as the root of a negative number, half a day, an unknown unit, or `"x"` as a number |
| `invalid_date`        | a stored date or a clock that is not a date, or a date beyond the years 0 to 9999        |
| `invalid_value`       | the row has a value that does not fit the type of its column                             |
| `too_many_steps`      | more than 100,000 steps                                                                  |

`parseFormula` throws `formula_syntax`, `formula_too_long` (more than 10,000 characters) or `formula_too_deep` (more than 100 levels). Parentheses, arguments, `not`, `-` before a value, the right side of `^` and the results of `? :` are each one level. A long chain such as `a + b + c` is not nested.

Each computed part is one step, and so are 10 characters or one item of a list that an operator or a function reads or makes. The limits count UTF-16 units, so an emoji counts as 2 or more characters here, unlike in `length`.
