import type { WorkspacePageApi } from './api.js';
import type { ShellEvent, ShellState } from './shell-state.js';

export interface PagesScope {
  readonly workspaceId: string;
  readonly subject: string;
}

/** What the command modules of the shell store share. */
export interface ShellContext {
  getState(): ShellState;
  send(event: ShellEvent): void;
  api(): WorkspacePageApi;
  /** A sender that goes quiet once another user has signed in. */
  currentSender(): (event: ShellEvent) => void;
  /** One at a time for each key; page changes use the ID of their workspace. */
  enqueue<T>(key: string, execute: () => Promise<T>): Promise<T>;
  nextSeq(): number;
}

export type Outcome<T> =
  { readonly ok: true; readonly value: T } | { readonly ok: false; readonly message: string };
