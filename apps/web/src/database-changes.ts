export interface FailedChange {
  readonly id: number;
  readonly workspaceId: string;
  readonly subject: string;
}

type ChangeScope = Omit<FailedChange, 'id'>;

/**
 * Reports failed changes of databases to the app. The database panel shows its own failures, but it
 * restarts when access to a page ends, and then nobody would hear of a change that still runs.
 */
export class DatabaseChanges {
  private readonly listeners = new Set<(failed: FailedChange) => void>();
  private newestId = 0;

  /** Changes up to this number were started before now. */
  get lastId(): number {
    return this.newestId;
  }

  subscribe(listener: (failed: FailedChange) => void): () => void {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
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
