/** Runs a function once after a delay. The returned function cancels it. Tests pass a fake clock. */
export type Schedule = (run: () => void, delayMs: number) => () => void;

export const scheduleTimeout: Schedule = (run, delayMs) => {
  const timer = setTimeout(run, delayMs);
  return () => clearTimeout(timer);
};

/** Holds at most one waiting timer per name; setting a name again replaces its timer. */
export class NamedTimers<Name extends string> {
  private readonly cancels = new Map<Name, () => void>();

  constructor(private readonly schedule: Schedule) {}

  has(name: Name): boolean {
    return this.cancels.has(name);
  }

  set(name: Name, delayMs: number, run: () => void): void {
    this.clear(name);
    const cancel = this.schedule(() => {
      this.cancels.delete(name);
      run();
    }, delayMs);
    this.cancels.set(name, cancel);
  }

  clear(...names: readonly Name[]): void {
    for (const name of names) {
      this.cancels.get(name)?.();
      this.cancels.delete(name);
    }
  }
}
