export const CPU_LIMIT_MS = 6_000;

export interface CpuRun<T> {
  readonly result: T;
  readonly cpuMs: number;
}

export function measureCpu<T>(operation: () => Promise<T>): Promise<CpuRun<T>>;
export function measureCpu<T>(operation: () => T): CpuRun<T>;
export function measureCpu<T>(operation: () => T | Promise<T>): CpuRun<T> | Promise<CpuRun<T>> {
  const started = process.threadCpuUsage();
  const finish = (result: T): CpuRun<T> => {
    const { user, system } = process.threadCpuUsage(started);
    return { result, cpuMs: (user + system) / 1_000 };
  };
  const result = operation();
  return result instanceof Promise ? result.then(finish) : finish(result);
}
