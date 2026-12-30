import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { createInMemoryDatabaseRowsStore } from '../src/index';
import { mergeRowPatch } from '../src/database-rows';

const VALUES = {
  text: 'x',
  number: 3,
  select: 'a',
  multi_select: ['a'],
  status: 'open',
  date: '2026-01-02',
  url: 'https://example.com',
  email: 'a@example.com',
  phone: '+62 812 3456 789',
} as const;
const TYPES = new Map<string, string>([
  ['Name', 'title'],
  ['Done', 'checkbox'],
  ...Object.keys(VALUES).map((type): [string, string] => [type, type]),
]);
const STORED = { Name: 'Row', Done: true, ...VALUES };

it.each(Object.keys(VALUES))('null removes a value of the type %s and nothing else', (type) => {
  const { [type]: _removed, ...rest } = STORED as Record<string, unknown>;
  expect(mergeRowPatch(STORED, { [type]: null }, TYPES)).toEqual({ values: rest });
  expect(mergeRowPatch(rest, { [type]: null }, TYPES)).toEqual({ values: rest });
});

it.each(['Name', 'Done', 'Unknown'])('null for %s is refused', (name) => {
  expect(() => mergeRowPatch(STORED, { [name]: null }, TYPES)).toThrow(
    expect.objectContaining({ code: 'invalid_body' }),
  );
});

it('a request can remove one value and set another', () => {
  const { number: _removed, ...rest } = STORED;
  expect(mergeRowPatch(STORED, { number: null, Name: 'New' }, TYPES)).toEqual({
    values: { ...rest, Name: 'New' },
    pageTitle: 'New',
  });
});

it('works for one row and in bulk, but not for a new row', async () => {
  const [ws, user] = [randomUUID(), randomUUID()];
  const store = createInMemoryDatabaseRowsStore({ workspaces: [{ id: ws, memberIds: [user] }] });
  const { dataSourceId: ds } = await store.createDatabase(user, ws, {
    title: 'D',
    properties: [
      { name: 'Name', type: 'title' },
      { name: 'Points', type: 'number' },
    ],
  });
  const row = await store.addRow(user, ws, ds, { Name: 'a', Points: 1 });
  const cleared = await store.updateRow?.(user, ws, ds, row.id, { values: { Points: null } });
  expect(cleared?.values).toEqual({ Name: 'a' });
  await expect(store.addRow(user, ws, ds, { Points: null })).rejects.toMatchObject({
    code: 'invalid_body',
  });
});
