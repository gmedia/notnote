import type { AddColumnType } from './add-column-model.js';
import { EMPTY_NEW_COLUMN_CONFIG } from './new-column-config.js';
import type { NewColumnConfigDraft } from './new-column-config.js';

export interface AddColumnDraft {
  readonly name: string;
  readonly type: AddColumnType;
  readonly config: NewColumnConfigDraft;
}

export const EMPTY_ADD_COLUMN_DRAFT: AddColumnDraft = {
  name: '',
  type: 'text',
  config: EMPTY_NEW_COLUMN_CONFIG,
};

function sameConfig(a: NewColumnConfigDraft, b: NewColumnConfigDraft): boolean {
  return (
    a.relationTargetId === b.relationTargetId &&
    a.relationLimit === b.relationLimit &&
    a.rollupRelation === b.rollupRelation &&
    a.rollupProperty === b.rollupProperty &&
    a.rollupFunction === b.rollupFunction &&
    a.formulaExpression === b.formulaExpression
  );
}

export function isBlankAddColumnDraft(draft: AddColumnDraft): boolean {
  return (
    draft.name === '' &&
    draft.type === EMPTY_ADD_COLUMN_DRAFT.type &&
    sameConfig(draft.config, EMPTY_NEW_COLUMN_CONFIG)
  );
}

export interface AddColumnSubmission {
  readonly token: number;
  readonly revision: number;
}

/** Keeps add-column drafts and pending state separate for each database, workspace and user scope. */
export class AddColumnDraftStore {
  private readonly drafts = new Map<string, AddColumnDraft>();
  private readonly revisions = new Map<string, number>();
  private readonly pending = new Map<string, number>();
  private readonly listeners = new Set<() => void>();
  private nextToken = 0;

  get(scope: string): AddColumnDraft {
    return this.drafts.get(scope) ?? EMPTY_ADD_COLUMN_DRAFT;
  }

  revision(scope: string): number {
    return this.revisions.get(scope) ?? 0;
  }

  set(scope: string, draft: AddColumnDraft): void {
    if (isBlankAddColumnDraft(draft)) this.drafts.delete(scope);
    else this.drafts.set(scope, draft);
    this.revisions.set(scope, this.revision(scope) + 1);
    this.notify();
  }

  clear(scope: string): void {
    this.drafts.delete(scope);
    this.revisions.set(scope, this.revision(scope) + 1);
    this.notify();
  }

  /** Clears only the draft that was submitted, keeping a newer one typed in the meantime. */
  clearIfRevision(scope: string, revision: number): boolean {
    if (this.revision(scope) !== revision) return false;
    this.clear(scope);
    return true;
  }

  beginSubmit(scope: string): AddColumnSubmission {
    const token = ++this.nextToken;
    this.pending.set(scope, token);
    this.notify();
    return { token, revision: this.revision(scope) };
  }

  finishSubmit(scope: string, token: number): void {
    if (this.pending.get(scope) !== token) return;
    this.pending.delete(scope);
    this.notify();
  }

  isPending(scope: string): boolean {
    return this.pending.has(scope);
  }

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  };

  private notify(): void {
    for (const listener of [...this.listeners]) listener();
  }
}

export const addColumnDrafts = new AddColumnDraftStore();
