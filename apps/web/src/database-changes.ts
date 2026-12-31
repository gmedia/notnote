export interface FailedChange {
  readonly id: number;
  readonly workspaceId: string;
  readonly subject: string;
}

export type ChangeScope = Omit<FailedChange, 'id'>;

/**
 * Reports failed changes of databases to the app. The database panel shows its own failures, but it
 * restarts when access to a page ends, and then nobody would hear of a change that still runs.
 */
export class DatabaseChanges {
  private readonly listeners = new Set<(failed: FailedChange) => void>();
  private readonly listListeners = new Set<(scope: ChangeScope) => void>();
  private newestId = 0;

  /** Changes up to this number were started before now. */
  get lastId(): number {
    return this.newestId;
  }

  subscribe(listener: (failed: FailedChange) => void): () => void {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  }

  subscribeListRefresh(listener: (scope: ChangeScope) => void): () => void {
    this.listListeners.add(listener);
    return () => void this.listListeners.delete(listener);
  }

  requestListRefresh(scope: ChangeScope): void {
    for (const listener of [...this.listListeners]) listener({ ...scope });
  }

  /** Reports text that was typed but never sent. The number is older than that of every change. */
  lose(scope: ChangeScope): void {
    for (const listener of [...this.listeners]) listener({ ...scope, id: 0 });
  }

  async watch<T>(scope: ChangeScope, change: () => Promise<T>): Promise<T> {
    this.newestId += 1;
    const failed: FailedChange = { ...scope, id: this.newestId };
    try {
      return await change();
    } catch (error) {
      for (const listener of [...this.listeners]) listener(failed);
      throw error;
    }
  }
}

export const databaseChanges = new DatabaseChanges();
