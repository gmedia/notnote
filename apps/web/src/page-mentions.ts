import { pageDisplayTitle } from './tree-model.js';
import type { PageDto } from './types.js';

/** What starts a list of pages in the text. */
export type MentionTriggerKind = 'at' | 'brackets';

export interface MentionTrigger {
  readonly active: boolean;
  readonly kind: MentionTriggerKind | null;
  readonly query: string;
  readonly triggerLength: number;
}

export const INACTIVE_MENTION_TRIGGER: MentionTrigger = {
  active: false,
  kind: null,
  query: '',
  triggerLength: 0,
};

export const MENTION_MAX_QUERY_LENGTH = 100;
export const NO_ACCESS_TEXT = 'No access or deleted page';
export const MENTION_TITLE_NOTE = 'The title is stored with the text.';
export const MENTION_PAGE_LIMIT = 50;

function isSpace(character: string): boolean {
  return character === ' ' || character === '\n' || character === '\t' || character === '\r';
}

function isAtBoundary(text: string, index: number): boolean {
  if (index === 0) return true;
  const before = text.charAt(index - 1);
  return (
    isSpace(before) || before === '(' || before === '[' || before === '{' || before === '\ufffc'
  );
}

function isValidQuery(query: string): boolean {
  if (query.length > MENTION_MAX_QUERY_LENGTH) return false;
  if (query.length > 0 && isSpace(query.charAt(0))) return false;
  for (const character of query) {
    if (character === '\ufffc' || character === '\n' || character === '\r') return false;
  }
  return true;
}

interface TriggerCandidate {
  readonly start: number;
  readonly kind: MentionTriggerKind;
  readonly query: string;
}

function latestCandidate(text: string): TriggerCandidate | null {
  for (let index = text.length - 1; index >= 0; index -= 1) {
    const character = text.charAt(index);
    if (character === '@' && isAtBoundary(text, index)) {
      const query = text.slice(index + 1);
      if (isValidQuery(query)) return { start: index, kind: 'at', query };
      return null;
    }
    if (character === '[' && text.charAt(index - 1) === '[') {
      const start = index - 1;
      const query = text.slice(index + 1);
      if (isValidQuery(query) && !query.includes(']]')) {
        return { start, kind: 'brackets', query };
      }
      return null;
    }
  }
  return null;
}

/** The `@` or `[[` before the cursor with the text after it. */
export function parseMentionTrigger(textBeforeCursor: string): MentionTrigger {
  const candidate = latestCandidate(textBeforeCursor);
  if (candidate === null) return INACTIVE_MENTION_TRIGGER;
  return {
    active: true,
    kind: candidate.kind,
    query: candidate.query,
    triggerLength: textBeforeCursor.length - candidate.start,
  };
}

export type PagesStatus = 'idle' | 'loading' | 'ready' | 'error';

export interface MentionAttrs {
  readonly id?: unknown;
  readonly kind?: unknown;
  readonly label?: unknown;
}

export type MentionDisplay =
  | {
      readonly kind: 'page';
      readonly pageId: string;
      readonly text: string;
      readonly openable: true;
    }
  | {
      readonly kind: 'unavailable';
      readonly text: typeof NO_ACCESS_TEXT;
      readonly openable: false;
    }
  | { readonly kind: 'label'; readonly text: string; readonly openable: boolean };

function textAttribute(value: unknown): string | null {
  return typeof value === 'string' && value !== '' ? value : null;
}

export interface MentionDisplayKnowledge {
  /** The page was confirmed accessible after the loaded tree was read, for example by search. */
  readonly confirmedAccessible?: boolean;
  /** The page was already known to be gone or not visible. */
  readonly knownUnavailable?: boolean;
}

export type MentionPageAvailability = 'accessible' | 'unavailable' | 'unknown';

export interface MentionAccessToken {
  readonly treeGeneration: number;
  readonly revision: number;
}

/** What a mention shows: the current title when known, the stored label otherwise. */
export function mentionDisplay(
  attrs: MentionAttrs,
  pages: readonly PageDto[],
  pagesStatus: PagesStatus,
  knowledge: MentionDisplayKnowledge = {},
): MentionDisplay {
  const id = textAttribute(attrs.id);
  const kind = textAttribute(attrs.kind);
  const label = textAttribute(attrs.label);
  const fallback = label ?? 'Mention (not supported yet)';
  if (kind !== 'page' || id === null) {
    return { kind: 'label', text: fallback, openable: false };
  }
  const page = pages.find((candidate) => candidate.id === id);
  if (page !== undefined) {
    return { kind: 'page', pageId: id, text: pageDisplayTitle(page.title), openable: true };
  }
  if (knowledge.knownUnavailable === true) {
    return { kind: 'unavailable', text: NO_ACCESS_TEXT, openable: false };
  }
  return { kind: 'label', text: fallback, openable: true };
}

/** The pages that match the text, with recent pages first when nothing is typed. */
export function filterMentionPages(
  pages: readonly PageDto[],
  query: string,
  recentIds: readonly string[] = [],
): readonly PageDto[] {
  const candidates = pages.filter((page) => page.kind === 'page');
  const needle = query.trim().toLowerCase();
  if (needle === '') {
    const byId = new Map(candidates.map((page) => [page.id, page]));
    const seen = new Set<string>();
    const result: PageDto[] = [];
    for (const id of recentIds) {
      const page = byId.get(id);
      if (page !== undefined && !seen.has(id)) {
        seen.add(id);
        result.push(page);
      }
    }
    for (const page of candidates) {
      if (!seen.has(page.id)) {
        seen.add(page.id);
        result.push(page);
      }
    }
    return result.slice(0, MENTION_PAGE_LIMIT);
  }
  return candidates
    .filter((page) => pageDisplayTitle(page.title).toLowerCase().includes(needle))
    .slice(0, MENTION_PAGE_LIMIT);
}

/** The found pages first, then pages of the loaded tree that the answer does not name. */
export function mergeMentionPages(
  remote: readonly PageDto[],
  local: readonly PageDto[],
  query: string,
): readonly PageDto[] {
  const needle = query.trim().toLowerCase();
  const seen = new Set<string>();
  const result: PageDto[] = [];
  for (const page of [...remote, ...local]) {
    if (page.kind !== 'page' || seen.has(page.id)) continue;
    if (needle !== '' && !pageDisplayTitle(page.title).toLowerCase().includes(needle)) continue;
    seen.add(page.id);
    result.push(page);
  }
  return result.slice(0, MENTION_PAGE_LIMIT);
}

export function createPageLabel(query: string): string {
  return `Create page "${query.trim()}"`;
}

export interface MentionScope {
  readonly workspaceId: string;
  readonly subject: string;
  readonly pageId: string;
  readonly databaseId?: string;
}

export function mentionScopeKey(scope: MentionScope): string {
  return `${scope.workspaceId}\u0000${scope.subject}\u0000${scope.pageId}\u0000${scope.databaseId ?? ''}`;
}

export interface MentionRecentsScope {
  readonly workspaceId: string;
  readonly subject: string;
}

const EMPTY_RECENTS: readonly string[] = [];

/** Pages opened in this tab. Nothing is written to browser storage. */
export class MentionRecents {
  private readonly entries = new Map<string, readonly string[]>();

  constructor(private readonly limit = 20) {}

  private key(scope: MentionRecentsScope): string {
    return `${scope.workspaceId}\u0000${scope.subject}`;
  }

  record(scope: MentionRecentsScope, pageId: string): void {
    const key = this.key(scope);
    const previous = this.entries.get(key) ?? EMPTY_RECENTS;
    const next = [pageId, ...previous.filter((id) => id !== pageId)].slice(0, this.limit);
    this.entries.set(key, next);
  }

  list(scope: MentionRecentsScope): readonly string[] {
    return this.entries.get(this.key(scope)) ?? EMPTY_RECENTS;
  }
}

export const mentionRecents = new MentionRecents();

export interface MentionEnvironment {
  readonly workspaceId: string;
  readonly subject: string;
  readonly databaseId?: string;
  readonly pages: readonly PageDto[];
  readonly pagesStatus: PagesStatus;
  readonly recentPageIds: readonly string[];
  readonly openPage: (pageId: string) => void;
  readonly createChildPage: (input: {
    readonly title: string;
    readonly parentId: string;
  }) => Promise<PageDto | null>;
  readonly verifyPageAccess?: (pageId: string) => Promise<MentionPageAvailability>;
}

export interface MentionSurface extends MentionEnvironment {
  readonly pageId: string;
}

/** The current environment of one editor, shared with its mention views and menu. */
export class MentionState {
  private current: MentionSurface;
  private scopeKey: string;
  private generation = 0;
  private accessRevisionCounter = 0;
  private readonly unavailableIds = new Set<string>();
  private readonly confirmedGeneration = new Map<string, number>();
  private readonly confirmedRevision = new Map<string, number>();
  private readonly deniedRevision = new Map<string, number>();
  private readonly pendingVerifications = new Map<string, number>();
  private readonly attemptedVerifications = new Map<string, number>();
  private readonly listeners = new Set<() => void>();
  private version = 0;

  constructor(initial: MentionSurface) {
    this.current = initial;
    this.scopeKey = mentionScopeKey(initial);
  }

  getVersion = (): number => this.version;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  get surface(): MentionSurface {
    return this.current;
  }

  get pages(): readonly PageDto[] {
    return this.current.pages;
  }

  get recentPageIds(): readonly string[] {
    return this.current.recentPageIds;
  }

  get treeGeneration(): number {
    return this.generation;
  }

  get accessRevision(): number {
    return this.accessRevisionCounter;
  }

  captureAccessToken(): MentionAccessToken {
    return { treeGeneration: this.generation, revision: this.accessRevisionCounter };
  }

  update(next: MentionSurface): void {
    const previous = this.current;
    this.current = next;
    const nextScope = mentionScopeKey(next);
    const scopeChanged = nextScope !== this.scopeKey;
    if (scopeChanged) {
      this.scopeKey = nextScope;
      this.unavailableIds.clear();
      this.confirmedGeneration.clear();
      this.confirmedRevision.clear();
      this.deniedRevision.clear();
      this.pendingVerifications.clear();
      this.attemptedVerifications.clear();
      this.generation += 1;
      this.accessRevisionCounter += 1;
    } else if (previous.pages !== next.pages || previous.pagesStatus !== next.pagesStatus) {
      this.generation += 1;
      this.confirmedGeneration.clear();
      this.pendingVerifications.clear();
      this.attemptedVerifications.clear();
    }
    const displayChanged =
      previous.workspaceId !== next.workspaceId ||
      previous.subject !== next.subject ||
      previous.pageId !== next.pageId ||
      (previous.databaseId ?? '') !== (next.databaseId ?? '') ||
      previous.pages !== next.pages ||
      previous.pagesStatus !== next.pagesStatus ||
      previous.recentPageIds !== next.recentPageIds;
    if (!displayChanged) return;
    this.notify();
  }

  /** Records a page that search or creation proved readable at the captured tree generation. */
  rememberAccessiblePage(
    page: PageDto,
    token: MentionAccessToken = this.captureAccessToken(),
  ): boolean {
    return this.confirmAccessible(page.id, token);
  }

  isAccessiblePage(pageId: string): boolean {
    if (this.current.pages.some((candidate) => candidate.id === pageId)) return true;
    return this.confirmedGeneration.get(pageId) === this.generation;
  }

  isKnownUnavailable(pageId: string): boolean {
    if (this.current.pages.some((candidate) => candidate.id === pageId)) return false;
    return this.unavailableIds.has(pageId);
  }

  /** Whether the answer of the server about this page is still missing. */
  isVerifying(pageId: string): boolean {
    return this.pendingVerifications.get(pageId) === this.generation;
  }

  display(attrs: MentionAttrs): MentionDisplay {
    const id = textAttribute(attrs.id);
    const kind = textAttribute(attrs.kind);
    const pages = this.current.pages;
    const pagesStatus = this.current.pagesStatus;
    let confirmedAccessible = false;
    let knownUnavailable = false;
    if (kind === 'page' && id !== null) {
      if (pages.some((candidate) => candidate.id === id)) {
        this.unavailableIds.delete(id);
        this.confirmedGeneration.delete(id);
      } else if (pagesStatus === 'ready') {
        if (this.unavailableIds.has(id)) {
          knownUnavailable = true;
        } else if (this.confirmedGeneration.get(id) === this.generation) {
          confirmedAccessible = true;
        } else {
          this.requestVerification(id);
        }
      } else {
        knownUnavailable = this.unavailableIds.has(id);
      }
    }
    return mentionDisplay(attrs, pages, pagesStatus, { confirmedAccessible, knownUnavailable });
  }

  openPage(pageId: string): void {
    this.current.openPage(pageId);
  }

  createChildPage(title: string): Promise<PageDto | null> {
    const scopeKey = mentionScopeKey(this.current);
    const token = this.captureAccessToken();
    return this.current.createChildPage({ title, parentId: this.current.pageId }).then((page) => {
      if (page !== null && mentionScopeKey(this.current) === scopeKey) {
        this.rememberAccessiblePage(page, token);
      }
      return page;
    });
  }

  private confirmAccessible(pageId: string, token: MentionAccessToken): boolean {
    if (token.treeGeneration !== this.generation) return false;
    if ((this.deniedRevision.get(pageId) ?? -1) > token.revision) return false;
    const inTree = this.current.pages.some((candidate) => candidate.id === pageId);
    const wasUnavailable = this.unavailableIds.delete(pageId);
    const wasConfirmed = this.confirmedGeneration.get(pageId) === this.generation;
    if (inTree) this.confirmedGeneration.delete(pageId);
    else this.confirmedGeneration.set(pageId, this.generation);
    this.accessRevisionCounter += 1;
    this.confirmedRevision.set(pageId, this.accessRevisionCounter);
    if (wasUnavailable || (!inTree && !wasConfirmed)) this.notify();
    return true;
  }

  private denyAccess(pageId: string, token: MentionAccessToken): boolean {
    if (token.treeGeneration !== this.generation) return false;
    if ((this.confirmedRevision.get(pageId) ?? -1) > token.revision) return false;
    if (this.current.pages.some((candidate) => candidate.id === pageId)) return false;
    const wasUnavailable = this.unavailableIds.has(pageId);
    this.confirmedGeneration.delete(pageId);
    this.unavailableIds.add(pageId);
    this.accessRevisionCounter += 1;
    this.deniedRevision.set(pageId, this.accessRevisionCounter);
    if (!wasUnavailable) this.notify();
    return true;
  }

  private requestVerification(pageId: string): void {
    const verify = this.current.verifyPageAccess;
    if (verify === undefined) return;
    const generation = this.generation;
    if (this.pendingVerifications.get(pageId) === generation) return;
    if (this.attemptedVerifications.get(pageId) === generation) return;
    const token = this.captureAccessToken();
    this.pendingVerifications.set(pageId, generation);
    this.attemptedVerifications.set(pageId, generation);
    const settle = (result: MentionPageAvailability): void => {
      const wasPending = this.pendingVerifications.get(pageId) === generation;
      if (wasPending) this.pendingVerifications.delete(pageId);
      if (result === 'accessible') this.confirmAccessible(pageId, token);
      else if (result === 'unavailable') this.denyAccess(pageId, token);
      else if (wasPending) this.notify();
    };
    void Promise.resolve()
      .then(() => verify(pageId))
      .then(settle, () => settle('unknown'));
  }

  private notify(): void {
    this.version += 1;
    for (const listener of Array.from(this.listeners)) listener();
  }
}
