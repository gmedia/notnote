import { expect, it } from 'vitest';
import { keepRowOrder } from '../src/row-order.js';

it('keeps the order on screen and puts unknown rows at the end', () => {
  const rowsOf = (...ids: string[]) => ids.map((id) => ({ id, pageId: id, values: { from: id } }));
  const ids = keepRowOrder(rowsOf('a', 'b', 'c', 'd'), rowsOf('c', 'gone', 'a')).map(
    ({ id }) => id,
  );
  expect(ids).toEqual(['c', 'a', 'b', 'd']);
});
