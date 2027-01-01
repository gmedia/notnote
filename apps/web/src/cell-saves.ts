import { formatRequestError } from './api.js';
import type { CellDraft } from './cell-value.js';
import type { ColumnChange } from './column-edit.js';
import type { DatabaseRowDto, RowValues } from './database-client.js';
import type { OptionChange } from './property-config.js';

export interface CellChange {
  readonly dataSourceId: string;
  readonly rowId: string;
  readonly rowLabel: string;
  readonly column: string;
  /** `null` removes the value. */
  readonly value: unknown;
  /** What to show while saving when it differs from the sent value, such as a relation object. */
  readonly shown?: unknown;
  readonly draft: CellDraft;
  /** Identifies the board or table action that started this change, for late failure scoping. */
  readonly origin?: string;
}

export interface CellFailure extends Omit<CellChange, 'value'> {
  readonly id: number;
  readonly reason: string;
}

export interface SourceSaves {
  readonly running: number;
  /** Counts the finished requests, with and without success. */
  readonly settled: number;
}

export interface CellSavesState {
  /** Values by row and column that are newer than the loaded rows. */
  readonly values: ReadonlyMap<string, ReadonlyMap<string, unknown>>;
  readonly valuesByOrigin?: ReadonlyMap<string, ReadonlyMap<string, ReadonlyMap<string, unknown>>>;
  readonly failures: readonly CellFailure[];
  readonly sources: ReadonlyMap<string, SourceSaves>;
}

interface WaitingCell {
  readonly id: number;
  readonly value: unknown;
  readonly shown?: unknown;
  readonly origin?: string;
}

interface SavedCell {
  readonly at: number;
  readonly value: unknown;
  readonly shown?: unknown;
  readonly origin?: string;
}

interface CellRecord {
  readonly dataSourceId: string;
  readonly rowId: string;
  readonly column: string;
  readonly waiting: WaitingCell | null;
  readonly saved: SavedCell | null;
}

type SendCell = (dataSourceId: string, rowId: string, values: RowValues) => Promise<unknown>;

const NO_SAVES: SourceSaves = { running: 0, settled: 0 };

function cellKey(rowId: string, column: string): string {
  return JSON.stringify([rowId, column]);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isRelationAnswer(value: unknown): boolean {
  return (
    isRecord(value) && Array.isArray(value['items']) && typeof value['hiddenCount'] === 'number'
  );
}

const COMPUTED_ANSWER_TYPES = new Set(['number', 'date', 'list', 'text', 'checkbox', 'error']);

/** Rollup and formula answers are typed objects with a payload or an error code. */
function isComputedAnswer(value: unknown): boolean {
  if (!isRecord(value)) return false;
  const type = value['type'];
  if (typeof type !== 'string' || !COMPUTED_ANSWER_TYPES.has(type)) return false;
  return type === 'error' ? typeof value['code'] === 'string' : 'value' in value;
}

function shownOf(cell: WaitingCell | SavedCell): unknown {
  return cell.shown !== undefined ? cell.shown : cell.value;
}

export function savesOf(state: CellSavesState, dataSourceId: string): SourceSaves {
  return state.sources.get(dataSourceId) ?? NO_SAVES;
}

const NO_NEWER_VALUES: CellSavesState['values'] = new Map();

export function valuesForOrigin(state: CellSavesState, origin: string): CellSavesState['values'] {
  return state.valuesByOrigin?.get(origin) ?? NO_NEWER_VALUES;
}

/** Puts values that are newer than the loaded rows into them. Other rows stay the same objects. */
export function showNewerValues(
  rows: readonly DatabaseRowDto[],
  newer: CellSavesState['values'],
): readonly DatabaseRowDto[] {
  return rows.map((row) => {
    const values = newer.get(row.id);
    if (values === undefined) return row;
    const kept = Object.entries(row.values).filter(([name]) => !values.has(name));
    const added = [...values].filter(([, value]) => value !== null);
    return { ...row, values: Object.fromEntries([...kept, ...added]) };
  });
}

/**
 * Saves cells in the background. A new value is shown at once; the requests of one row are sent one
 * after the other, so the last change wins. After a failure the last saved value is shown again.
 */
export class CellSaves {
  private readonly listeners = new Set<() => void>();
  private readonly cells = new Map<string, CellRecord>();
  private readonly queues = new Map<string, Promise<void>>();
  private readonly queueSources = new Map<string, string>();
  private readonly loadEpochs = new Map<string, number>();
  private readonly loadFinishedAt = new Map<string, number>();
  private readonly runningLoads = new Map<string, number>();
  private failures: readonly CellFailure[] = [];
  private sources: ReadonlyMap<string, SourceSaves> = new Map();
  private state: CellSavesState = { values: new Map(), failures: [], sources: new Map() };
  private clock = 0;
  private onLost: (() => void) | null = null;

  constructor(
    private readonly send: SendCell,
    private readonly isComputedColumn?: (dataSourceId: string, column: string) => boolean,
  ) {}

  readonly getState = (): CellSavesState => this.state;

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  };

  save(change: CellChange): void {
    const { dataSourceId, rowId, column, value } = change;
    const key = cellKey(rowId, column);
    const id = ++this.clock;
    const saved = this.cells.get(key)?.saved ?? null;
    const shown = change.shown === undefined ? {} : { shown: change.shown };
    const origin = change.origin === undefined ? {} : { origin: change.origin };
    this.cells.set(key, {
      dataSourceId,
      rowId,
      column,
      saved,
      waiting: { id, value, ...shown, ...origin },
    });
    this.failures = this.failures.filter((failure) => !this.isSameCell(failure, change));
    this.count(dataSourceId, { running: 1, settled: 0 });
    const request = async (): Promise<void> => {
      const loadEpoch = this.loadEpochs.get(dataSourceId) ?? 0;
      const sentAt = ++this.clock;
      try {
        const answer = await this.send(dataSourceId, rowId, Object.fromEntries([[column, value]]));
        const at = ++this.clock;
        this.finish(key, id, { at, value, ...shown, ...origin });
        if (this.mayMergeAnswer(dataSourceId, loadEpoch, sentAt)) {
          this.mergeAnswer(dataSourceId, rowId, column, answer, at, change.origin);
        }
      } catch (error) {
        this.fail(key, id, change, formatRequestError(error));
      }
      this.count(dataSourceId, { running: -1, settled: 1 });
      this.publish();
    };
    const queue = (this.queues.get(rowId) ?? Promise.resolve()).then(request);
    this.queues.set(rowId, queue);
    this.queueSources.set(rowId, dataSourceId);
    void queue.then(() => {
      if (this.queues.get(rowId) !== queue) return;
      this.queues.delete(rowId);
      this.queueSources.delete(rowId);
    });
    this.publish();
  }

  /** Tells the user about text that never became a request. */
  report(change: Omit<CellChange, 'value'>, reason: string): void {
    if (this.onLost !== null) return this.onLost();
    this.failures = [...this.failures, { ...change, id: ++this.clock, reason }];
    this.publish();
  }

  /** Nobody shows failures from now on. Requests go on, and `onLost` hears of lost text. */
  close(onLost: () => void): void {
    this.onLost = onLost;
  }

  dismiss(id: number): void {
    this.failures = this.failures.filter((failure) => failure.id !== id);
    this.publish();
  }

  /** Resolves when no request is running or waiting, or only for one database when given. */
  async whenIdle(dataSourceId?: string): Promise<void> {
    for (;;) {
      const waiting = [...this.queues].filter(
        ([rowId]) => dataSourceId === undefined || this.queueSources.get(rowId) === dataSourceId,
      );
      if (waiting.length === 0) return;
      await Promise.all(waiting.map(([, queue]) => queue));
    }
  }

  /**
   * Waits until running saves have settled, then starts a load. A load that overlaps a save can
   * return values from before the save committed; waiting keeps the loaded rows newer than it.
   */
  async startLoadAfterSaves(dataSourceId: string): Promise<() => void> {
    await this.whenIdle(dataSourceId);
    return this.startLoad(dataSourceId);
  }

  /** Call the result when the rows were loaded: they contain what was saved before this call. */
  startLoad(dataSourceId: string): () => void {
    const startedAt = ++this.clock;
    this.loadEpochs.set(dataSourceId, (this.loadEpochs.get(dataSourceId) ?? 0) + 1);
    this.runningLoads.set(dataSourceId, (this.runningLoads.get(dataSourceId) ?? 0) + 1);
    let done = false;
    return () => {
      if (done) return;
      done = true;
      this.finishLoad(dataSourceId, startedAt);
    };
  }

  private finishLoad(dataSourceId: string, startedAt: number): void {
    const running = (this.runningLoads.get(dataSourceId) ?? 1) - 1;
    if (running > 0) this.runningLoads.set(dataSourceId, running);
    else this.runningLoads.delete(dataSourceId);
    this.loadFinishedAt.set(dataSourceId, ++this.clock);
    for (const [key, cell] of this.cells) {
      if (cell.dataSourceId !== dataSourceId) continue;
      if (cell.saved !== null && cell.saved.at < startedAt) this.put(key, { ...cell, saved: null });
    }
    this.publish();
  }

  /** Follows renamed or removed options in the values that were saved after the rows loaded. */
  changeOptions(dataSourceId: string, change: OptionChange): void {
    if (change.renames.length === 0 && change.removed.length === 0) return;
    const renames = new Map(change.renames.map((rename) => [rename.from, rename.to] as const));
    const removed = new Set(change.removed);
    const transform = (value: unknown): unknown => {
      if (typeof value === 'string') {
        if (removed.has(value)) return null;
        return renames.get(value) ?? value;
      }
      if (!Array.isArray(value)) return value;
      let changed = false;
      const next: unknown[] = [];
      for (const item of value) {
        if (typeof item !== 'string') {
          next.push(item);
          continue;
        }
        if (removed.has(item)) {
          changed = true;
          continue;
        }
        const renamed = renames.get(item) ?? item;
        if (renamed !== item) changed = true;
        next.push(renamed);
      }
      return changed ? next : value;
    };
    for (const [key, cell] of [...this.cells]) {
      if (cell.dataSourceId !== dataSourceId || cell.column !== change.propertyName) continue;
      const saved =
        cell.saved === null ? null : { ...cell.saved, value: transform(cell.saved.value) };
      const waiting =
        cell.waiting === null ? null : { ...cell.waiting, value: transform(cell.waiting.value) };
      if (saved === cell.saved && waiting === cell.waiting) continue;
      this.put(key, { ...cell, saved, waiting });
    }
    this.publish();
  }

  /** Follows a renamed or deleted column. No request may be running. */
  changeColumn(dataSourceId: string, { from, to }: ColumnChange): void {
    const isChanged = (cell: { dataSourceId: string; column: string }): boolean =>
      cell.dataSourceId === dataSourceId && cell.column === from;
    for (const [key, cell] of [...this.cells]) {
      if (!isChanged(cell)) continue;
      this.cells.delete(key);
      if (to !== null) this.cells.set(cellKey(cell.rowId, to), { ...cell, column: to });
    }
    this.failures = this.failures.map((failure) =>
      to !== null && isChanged(failure) ? { ...failure, column: to } : failure,
    );
    this.publish();
  }

  private isSameCell(a: Omit<CellChange, 'value'>, b: Omit<CellChange, 'value'>): boolean {
    return a.rowId === b.rowId && a.column === b.column;
  }

  /** A save answer merges only when no reload began, returned or is running after it was sent. */
  private mayMergeAnswer(dataSourceId: string, loadEpoch: number, sentAt: number): boolean {
    if ((this.loadEpochs.get(dataSourceId) ?? 0) !== loadEpoch) return false;
    if ((this.loadFinishedAt.get(dataSourceId) ?? 0) > sentAt) return false;
    return (this.runningLoads.get(dataSourceId) ?? 0) === 0;
  }

  /** Merges only computed values and the canonical edited relation, never other columns. */
  private mergeAnswer(
    dataSourceId: string,
    rowId: string,
    editedColumn: string,
    answer: unknown,
    at: number,
    origin: string | undefined,
  ): void {
    if (!isRecord(answer)) return;
    const values = answer['values'];
    if (!isRecord(values)) return;
    const originField = origin === undefined ? {} : { origin };
    for (const [column, value] of Object.entries(values)) {
      const editedRelation = column === editedColumn && isRelationAnswer(value);
      if (!editedRelation && !this.isComputedField(dataSourceId, column, value)) continue;
      const key = cellKey(rowId, column);
      const existing = this.cells.get(key);
      const saved: SavedCell = { at, value, ...originField };
      if (existing === undefined) {
        this.cells.set(key, { dataSourceId, rowId, column, waiting: null, saved });
      } else {
        this.put(key, { ...existing, saved });
      }
    }
  }

  private isComputedField(dataSourceId: string, column: string, value: unknown): boolean {
    return this.isComputedColumn?.(dataSourceId, column) ?? isComputedAnswer(value);
  }

  private put(key: string, cell: CellRecord): void {
    if (cell.waiting === null && cell.saved === null) this.cells.delete(key);
    else this.cells.set(key, cell);
  }

  private finish(key: string, id: number, saved: CellRecord['saved']): void {
    const cell = this.cells.get(key);
    if (cell === undefined) return;
    this.put(key, { ...cell, saved, waiting: cell.waiting?.id === id ? null : cell.waiting });
  }

  /** The user already replaced the value when a newer one waits, so only the newest is reported. */
  private fail(key: string, id: number, change: CellChange, reason: string): void {
    const cell = this.cells.get(key);
    if (cell === undefined || cell.waiting?.id !== id) return;
    this.put(key, { ...cell, waiting: null });
    this.report(change, reason);
  }

  private count(dataSourceId: string, by: SourceSaves): void {
    const { running, settled } = this.sources.get(dataSourceId) ?? NO_SAVES;
    const next = { running: running + by.running, settled: settled + by.settled };
    this.sources = new Map(this.sources).set(dataSourceId, next);
  }

  private publish(): void {
    const values = new Map<string, Map<string, unknown>>();
    const valuesByOrigin = new Map<string, Map<string, Map<string, unknown>>>();
    const putOrigin = (origin: string, rowId: string, column: string, value: unknown): void => {
      const rows = valuesByOrigin.get(origin) ?? new Map<string, Map<string, unknown>>();
      valuesByOrigin.set(origin, rows);
      const row = rows.get(rowId) ?? new Map<string, unknown>();
      rows.set(rowId, row.set(column, value));
    };
    for (const { rowId, column, waiting, saved } of this.cells.values()) {
      const row = values.get(rowId) ?? new Map<string, unknown>();
      const current = waiting ?? saved;
      values.set(rowId, row.set(column, current === null ? null : shownOf(current)));
      if (waiting !== null && waiting.origin !== undefined) {
        putOrigin(waiting.origin, rowId, column, shownOf(waiting));
      }
      if (saved !== null && saved.origin !== undefined && saved.origin !== waiting?.origin) {
        putOrigin(saved.origin, rowId, column, shownOf(saved));
      }
    }
    this.state = { values, failures: this.failures, sources: this.sources, valuesByOrigin };
    for (const listener of [...this.listeners]) listener();
  }
}
