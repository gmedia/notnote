import { describe, expect, it } from 'vitest';
import { chainLevelsWithDatabases, resolveChainAccess } from '../src/index';
import type { AccessLevel, PageGrantLevels } from '../src/index';

const effective = (...chain: PageGrantLevels[]): AccessLevel =>
  resolveChainAccess(chainLevelsWithDatabases(chain, 'manage'), 'manage');

describe('chainLevelsWithDatabases', () => {
  it.each<[string, PageGrantLevels[], AccessLevel]>([
    ['no grants', [{}], 'manage'],
    ['database none on a row page', [{ database: 'none' }], 'none'],
    ['database read on a row page', [{ database: 'read' }], 'read'],
    ['own grant over database none', [{ own: 'edit', database: 'none' }], 'edit'],
    ['own none over database manage', [{ own: 'none', database: 'manage' }], 'none'],
    ['database none under a manage parent', [{ database: 'none' }, { own: 'manage' }], 'none'],
    ['database manage under a none parent', [{ database: 'manage' }, { own: 'none' }], 'none'],
    ['database edit under a read parent', [{ database: 'edit' }, { own: 'read' }], 'read'],
    ['database read under an edit parent', [{ database: 'read' }, { own: 'edit' }], 'read'],
    ['child of a denied row page', [{}, { database: 'none' }], 'none'],
    ['child of a capped row page', [{}, { database: 'manage' }, { own: 'none' }], 'none'],
    ['parent without a grant between', [{ database: 'manage' }, {}, { own: 'none' }], 'none'],
    ['row page below another row page', [{ database: 'manage' }, { database: 'read' }], 'read'],
  ])('%s', (_name, chain, expected) => {
    expect(effective(...chain)).toBe(expected);
  });

  it('uses the workspace default as the cap and keeps pages without grants undefined', () => {
    expect(chainLevelsWithDatabases([{ database: 'manage' }, {}], 'read')).toEqual([
      'read',
      undefined,
    ]);
    expect(chainLevelsWithDatabases([], 'manage')).toEqual([]);
  });
});
