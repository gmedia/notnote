import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { createDatabaseClient } from '../src/database-client.js';
import { databaseChanges } from '../src/database-changes.js';
import type { FailedChange } from '../src/database-changes.js';

const SCOPE = { workspaceId: 'ws', subject: 'bob' };

describe('failed database changes', () => {
  let failures: FailedChange[] = [];
  let unsubscribe: () => void = () => {};

  beforeEach(() => {
    failures = [];
    unsubscribe = databaseChanges.subscribe((failed) => failures.push(failed));
  });

  afterEach(() => unsubscribe());

  const clientFor = (fetchImpl: typeof fetch) => createDatabaseClient({ ...SCOPE, fetchImpl });
  const answering = (status: number) =>
    clientFor(() => Promise.resolve(new Response('{"rows":[]}', { status })));

  test('are reported with their scope, and the caller still gets the error', async () => {
    const client = answering(500);
    await expect(client.addRow('ds', {})).rejects.toMatchObject({ status: 500 });
    await expect(client.updateRow('ds', 'r', {})).rejects.toMatchObject({ status: 500 });
    await expect(client.deleteRow('ds', 'r')).rejects.toMatchObject({ status: 500 });
    expect(failures).toMatchObject([SCOPE, SCOPE, SCOPE]);
    expect(failures.at(-1)?.id).toBe(databaseChanges.lastId);
  });

  test('are reported when the network fails', async () => {
    const client = clientFor(() => Promise.reject(new TypeError('network')));
    await expect(client.addRow('ds', {})).rejects.toMatchObject({ status: 0 });
    expect(failures).toMatchObject([SCOPE]);
  });

  test('do not include saved changes or failed reads', async () => {
    await answering(201).addRow('ds', {});
    await expect(answering(500).listRows('ds')).rejects.toMatchObject({ status: 500 });
    expect(failures).toEqual([]);
  });

  test('keep the number from their start, so older and newer ones can be told apart', async () => {
    let answer: (response: Response) => void = () => {};
    const pending = clientFor(() => new Promise((resolve) => (answer = resolve))).addRow('ds', {});
    const restartedAt = databaseChanges.lastId;
    await expect(answering(500).addRow('ds', {})).rejects.toThrow();
    answer(new Response('', { status: 500 }));
    await expect(pending).rejects.toThrow();
    expect(failures.map(({ id }) => id <= restartedAt)).toEqual([false, true]);
  });
});
