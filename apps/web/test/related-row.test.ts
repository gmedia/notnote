import { describe, expect, it } from 'vitest';
import type { DatabaseRowDto } from '../src/database-client.js';
import type { RowHost } from '../src/open-row-model.js';
import { openRelatedRow } from '../src/related-row.js';

const row: DatabaseRowDto = { id: 'r1', pageId: 'p1', values: {} };

function hostWith(onOpenPage: RowHost['onOpenPage']): RowHost {
  return {
    sideSlot: null,
    page: null,
    onOpenPage,
    onAccessEnded: () => undefined,
    onTitle: () => undefined,
  };
}

describe('openRelatedRow', () => {
  it('opens a linked row after loading it', async () => {
    let opened = false;
    const outcome = await openRelatedRow({
      client: { getRow: () => Promise.resolve(row) },
      host: hostWith(async () => {
        opened = true;
        return true;
      }),
      targetDataSourceId: 'ds-target',
      rowId: 'r1',
      isWanted: () => true,
    });
    expect(outcome).toEqual({ status: 'opened' });
    expect(opened).toBe(true);
  });

  it('drops a late row answer after navigation changed', async () => {
    let wanted = true;
    let answer: (value: DatabaseRowDto) => void = () => {};
    let started: () => void = () => {};
    const requestStarted = new Promise<void>((resolve) => {
      started = resolve;
    });
    let opened = false;
    const pending = openRelatedRow({
      client: {
        getRow: () =>
          new Promise<DatabaseRowDto>((resolve) => {
            answer = resolve;
            started();
          }),
      },
      host: hostWith(async () => {
        opened = true;
        return true;
      }),
      targetDataSourceId: 'ds-target',
      rowId: 'r1',
      isWanted: () => wanted,
    });
    await requestStarted;
    wanted = false;
    answer(row);
    expect(await pending).toEqual({ status: 'superseded' });
    expect(opened).toBe(false);
  });
});
