/** What a comparison may still do. It is shared by all of its parts. */
export interface Work {
  /** How many more numbers it may compare. */
  left: number;
  /** Whether a part was too much work, so that the result is not the best one. */
  isCoarse: boolean;
}

/** Positions in two lists that belong together. */
export type Pair = readonly [first: number, second: number];

interface Row {
  /** The first diagonal. The others follow in steps of 2. */
  readonly low: number;
  readonly ends: Int32Array;
}

interface Search {
  readonly pairs: readonly Pair[];
  readonly x: number;
  readonly y: number;
  /** Whether it got to the end of both lists. */
  readonly isDone: boolean;
}

/** Every step needs memory too: 4 bytes. */
const MAX_STEPS = 2 ** 22;

/** The fewest steps for one part of lists that are too different to search them as a whole. */
const PART_STEPS = 2 ** 13;

/** What one part may use, so that a large one leaves enough for the others. */
export function shareOf({ left }: Work): number {
  return left / 4;
}

/** How many items at the start and at the end of two lists are the same. */
export function commonEnds(
  first: readonly number[],
  second: readonly number[],
): { readonly start: number; readonly end: number } {
  const max = Math.min(first.length, second.length);
  let start = 0;
  while (start < max && first[start] === second[start]) start += 1;
  let end = 0;
  while (end < max - start && first.at(-1 - end) === second.at(-1 - end)) end += 1;
  return { start, end };
}

/** Pairs equal items so that no two pairs cross, and as many as the work allows. */
export function commonPairs(
  first: readonly number[],
  second: readonly number[],
  work: Work,
): readonly Pair[] {
  const { start, end } = commonEnds(first, second);
  const pairs: Pair[] = [];
  for (let index = 0; index < start; index += 1) pairs.push([index, index]);

  // An item that the other list does not have would only make the search longer.
  const left = sharedPositions(first, second, start, end);
  const right = sharedPositions(second, first, start, end);
  const leftItems = left.map((position) => first[position] ?? 0);
  const rightItems = right.map((position) => second[position] ?? 0);
  const middle = middlePairs(leftItems, rightItems, work);
  for (const [x, y] of middle) pairs.push([left[x] ?? 0, right[y] ?? 0]);

  for (let index = end; index > 0; index -= 1) {
    pairs.push([first.length - index, second.length - index]);
  }
  return pairs;
}

function sharedPositions(
  items: readonly number[],
  others: readonly number[],
  start: number,
  end: number,
): readonly number[] {
  const shared = new Set(others.slice(start, others.length - end));
  const positions: number[] = [];
  for (let index = start; index < items.length - end; index += 1) {
    if (shared.has(items[index] ?? 0)) positions.push(index);
  }
  return positions;
}

function middlePairs(
  first: readonly number[],
  second: readonly number[],
  work: Work,
): readonly Pair[] {
  const best = searchPairs(first, second, Math.min(MAX_STEPS, shareOf(work)), work);
  if (best.isDone) return best.pairs;

  // Items that each list has once are found without a search. It is only for those between them.
  work.isCoarse = true;
  const pairs: Pair[] = [];
  let [x, y] = [0, 0];
  for (const next of [...longestChain(uniquePairs(first, second)), null]) {
    const [toX, toY] = next ?? [first.length, second.length];
    while (work.left > 0) {
      // To copy the rest of the lists takes time too, so a long rest gets more steps.
      const maxSteps = PART_STEPS + toX - x + toY - y;
      const found = searchPairs(first.slice(x, toX), second.slice(y, toY), maxSteps, work);
      for (const [left, right] of found.pairs) pairs.push([x + left, y + right]);
      [x, y] = [x + found.x, y + found.y];
      if (found.isDone) break;
    }
    if (next !== null) pairs.push(next);
    [x, y] = [toX + 1, toY + 1];
  }
  return pairs;
}

/**
 * Finds the most pairs that are possible (Myers), or those up to `x` and `y`, which is as far as it
 * gets with the steps. A diagonal has all positions with the same difference, and a row has how far
 * each diagonal gets with some edits.
 */
function searchPairs(
  first: readonly number[],
  second: readonly number[],
  maxSteps: number,
  work: Work,
): Search {
  if (first.length === 0 || second.length === 0) {
    return { pairs: [], x: first.length, y: second.length, isDone: true };
  }
  const rows: Row[] = [];
  let steps = 0;
  for (let edits = 0; ; edits += 1) {
    const low = -edits + 2 * Math.max(0, edits - second.length);
    const high = edits - 2 * Math.max(0, edits - first.length);
    const ends = new Int32Array((high - low) / 2 + 1);
    const previous = rows.at(-1);
    rows.push({ low, ends });
    let best = { x: 0, y: 0, diagonal: 0 };
    for (let diagonal = low; diagonal <= high; diagonal += 2) {
      const start = previous === undefined ? 0 : stepTo(previous, diagonal).x;
      let x = start;
      while (
        x < first.length &&
        x - diagonal < second.length &&
        first[x] === second[x - diagonal]
      ) {
        x += 1;
      }
      ends[(diagonal - low) / 2] = x;
      steps += 1 + x - start;
      const y = x - diagonal;
      if (x <= first.length && y <= second.length && x + y > best.x + best.y) {
        best = { x, y, diagonal };
      }
    }
    const isDone = best.x === first.length && best.y === second.length;
    if (isDone || steps > maxSteps) {
      work.left -= steps;
      return { pairs: readPairs(rows, best.diagonal), x: best.x, y: best.y, isDone };
    }
  }
}

/** Where a diagonal starts after one more edit, and the diagonal before that edit. */
function stepTo(
  { low, ends }: Row,
  diagonal: number,
): { readonly x: number; readonly from: number } {
  const index = (diagonal - 1 - low) / 2;
  const below = index < 0 ? -1 : (ends[index] ?? -1);
  const above = index + 1 >= ends.length ? -1 : (ends[index + 1] ?? -1);
  return below < above ? { x: above, from: diagonal + 1 } : { x: below + 1, from: diagonal - 1 };
}

function readPairs(rows: readonly Row[], last: number): readonly Pair[] {
  const pairs: Pair[] = [];
  let diagonal = last;
  for (let edits = rows.length - 1; edits >= 0; edits -= 1) {
    const row = rows[edits];
    const previous = rows[edits - 1];
    const step = previous === undefined ? { x: 0, from: 0 } : stepTo(previous, diagonal);
    const end = row?.ends[(diagonal - row.low) / 2] ?? 0;
    for (let x = end - 1; x >= step.x; x -= 1) pairs.push([x, x - diagonal]);
    diagonal = step.from;
  }
  return pairs.reverse();
}

/** Pairs the items that each list has once. The pairs can cross. */
export function uniquePairs(first: readonly number[], second: readonly number[]): readonly Pair[] {
  const inSecond = uniquePositions(second);
  const pairs: Pair[] = [];
  for (const [item, x] of uniquePositions(first)) {
    const y = inSecond.get(item) ?? -1;
    if (x >= 0 && y >= 0) pairs.push([x, y]);
  }
  return pairs;
}

/** The position of each item in the order of the list, or -1 for one that comes again. */
function uniquePositions(items: readonly number[]): ReadonlyMap<number, number> {
  const positions = new Map<number, number>();
  items.forEach((item, index) => positions.set(item, positions.has(item) ? -1 : index));
  return positions;
}

/** The longest part of the pairs that do not cross. The pairs are in the order of the first list. */
export function longestChain(pairs: readonly Pair[]): readonly Pair[] {
  /** For each length, the pair that ends a chain of that length the earliest. */
  const ends: number[] = [];
  const before = new Int32Array(pairs.length);
  pairs.forEach(([, second], index) => {
    let low = 0;
    let high = ends.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      if ((pairs[ends[middle] ?? 0]?.[1] ?? 0) < second) low = middle + 1;
      else high = middle;
    }
    before[index] = ends[low - 1] ?? -1;
    ends[low] = index;
  });

  const chain: Pair[] = [];
  let index = ends.at(-1) ?? -1;
  for (let pair = pairs[index]; pair !== undefined; pair = pairs[index]) {
    chain.push(pair);
    index = before[index] ?? -1;
  }
  return chain.reverse();
}
