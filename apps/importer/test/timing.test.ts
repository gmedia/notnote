import { setTimeout as wait } from 'node:timers/promises';
import { describe, expect, it } from 'vitest';
import { measureCpu } from './timing';

const WAIT_MS = 500;

describe('measureCpu', () => {
  it('returns the result of a synchronous operation without the time it waits', () => {
    const { result, cpuMs } = measureCpu(() =>
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, WAIT_MS),
    );

    expect(result).toBe('timed-out');
    expect(cpuMs).toBeLessThan(WAIT_MS / 2);
  });

  it('returns the result of an asynchronous operation without the time it waits', async () => {
    const { result, cpuMs } = await measureCpu(() => wait(WAIT_MS, 'done'));

    expect(result).toBe('done');
    expect(cpuMs).toBeLessThan(WAIT_MS / 2);
  });

  it('counts the work of the operation', async () => {
    const work = () => 'x'.repeat(5_000_000).split('').length;

    const direct = measureCpu(work);
    const awaited = await measureCpu(async () => {
      await wait(1);
      return work();
    });

    expect(direct.result).toBe(5_000_000);
    expect(direct.cpuMs).toBeGreaterThan(1);
    expect(awaited.result).toBe(5_000_000);
    expect(awaited.cpuMs).toBeGreaterThan(1);
  });
});
