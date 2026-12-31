import { useCallback, useEffect, useRef, useState } from 'react';
import { formatRequestError } from './api.js';
import type { DatabaseRowDto } from './database-client.js';
import { ROWS_PAGE_SIZE, appendNewRows } from './rows-paging.js';
import { loadFirstRows, loadRowsPage, rowsSourceKey } from './rows-source.js';
import type { RowsClient, RowsSource } from './rows-source.js';
import type { BoardStatus } from './components/database-board.js';

type BoardData = {
  readonly key: string;
  readonly rows: readonly DatabaseRowDto[];
  readonly nextOffset: number | null;
  readonly status: BoardStatus;
  readonly error: string | null;
  readonly loadingMore: boolean;
  readonly moreError: string | null;
};

type LocalAddition = {
  readonly row: DatabaseRowDto;
  readonly addedSeq: number;
};

export interface UseBoardRowsArgs {
  readonly active: boolean;
  readonly dataSourceId: string;
  readonly scopeKey: string;
  readonly source: RowsSource;
  readonly sourceKey: string;
  readonly refreshSeq: number;
  readonly listDatabasesLoading: boolean;
  readonly client: RowsClient;
}

const NO_BOARD_SOURCE: RowsSource = {};
const NO_BOARD_SOURCE_KEY = rowsSourceKey(NO_BOARD_SOURCE);
const INVALID_NEXT_OFFSET_MESSAGE =
  'The API returned an invalid next page offset. More rows may still exist; try loading them again.';

/** The filter/sort source the board loads from, following the last applied view or panel apply. */
export function useBoardSource(scopeKey: string) {
  const [state, setState] = useState<{
    readonly scope: string;
    readonly key: string;
    readonly source: RowsSource;
  }>({ scope: '', key: NO_BOARD_SOURCE_KEY, source: NO_BOARD_SOURCE });
  const matches = state.scope === scopeKey;
  const setBoardSource = useCallback((source: RowsSource, scope: string): void => {
    setState({ scope, key: rowsSourceKey(source), source });
  }, []);
  return {
    boardSource: matches ? state.source : NO_BOARD_SOURCE,
    boardSourceKey: matches ? state.key : NO_BOARD_SOURCE_KEY,
    setBoardSource,
  };
}

const LOADING_STATE = {
  status: 'loading',
  nextOffset: null,
  error: null,
  loadingMore: false,
  moreError: null,
} as const;

/** Loads board rows for the active view/filter in pages of 200 and never applies a stale answer. */
export function useBoardRows(args: UseBoardRowsArgs) {
  const { active, dataSourceId, scopeKey, source, sourceKey, refreshSeq, client } = args;
  const boardKey = JSON.stringify([scopeKey, sourceKey]);
  const [boardData, setBoardData] = useState<BoardData>({
    key: '',
    rows: [],
    ...LOADING_STATE,
  });

  const boardKeyRef = useRef(boardKey);
  boardKeyRef.current = boardKey;
  const sourceRef = useRef(source);
  sourceRef.current = source;
  const dsRef = useRef(dataSourceId);
  dsRef.current = dataSourceId;
  const clientRef = useRef(client);
  clientRef.current = client;
  const mountedRef = useRef(true);
  const genRef = useRef(0);
  const loadingMoreRef = useRef(false);
  const opSeqRef = useRef(0);
  const localAddedRef = useRef<{
    readonly key: string;
    readonly items: readonly LocalAddition[];
  }>({ key: '', items: [] });

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (!active) return;
    const gen = ++genRef.current;
    loadingMoreRef.current = false;
    if (dataSourceId === '') {
      setBoardData({
        key: boardKey,
        rows: [],
        status: 'ready',
        error: null,
        nextOffset: null,
        loadingMore: false,
        moreError: null,
      });
      return () => {
        if (genRef.current === gen) genRef.current += 1;
      };
    }
    setBoardData((prev) =>
      prev.key === boardKey
        ? { ...prev, status: 'loading', error: null, loadingMore: false, moreError: null }
        : { key: boardKey, rows: [], ...LOADING_STATE },
    );
    const loadSeq = ++opSeqRef.current;
    const load = async (): Promise<void> => {
      try {
        const page = await loadFirstRows(clientRef.current, dataSourceId, sourceRef.current);
        if (genRef.current !== gen || boardKeyRef.current !== boardKey) return;
        const serverIds = new Set(page.rows.map((row) => row.id));
        const previousItems =
          localAddedRef.current.key === boardKey ? localAddedRef.current.items : [];
        const keepItems: LocalAddition[] = [];
        const keepRows: DatabaseRowDto[] = [];
        for (const item of previousItems) {
          if (serverIds.has(item.row.id) || item.addedSeq <= loadSeq) continue;
          keepItems.push(item);
          keepRows.push(item.row);
        }
        localAddedRef.current = { key: boardKey, items: keepItems };
        setBoardData({
          key: boardKey,
          rows: appendNewRows(page.rows, keepRows),
          nextOffset: page.nextOffset,
          status: 'ready',
          error: null,
          loadingMore: false,
          moreError: null,
        });
      } catch (err) {
        if (genRef.current !== gen || boardKeyRef.current !== boardKey) return;
        setBoardData({
          key: boardKey,
          rows: [],
          nextOffset: null,
          status: 'error',
          error: formatRequestError(err),
          loadingMore: false,
          moreError: null,
        });
      }
    };
    void load();
    return () => {
      if (genRef.current === gen) genRef.current += 1;
    };
  }, [active, dataSourceId, boardKey, refreshSeq, client]);

  const boardScopeMatches = boardData.key === boardKey;
  const boardRows = boardScopeMatches ? boardData.rows : [];
  const boardStatus =
    dataSourceId === ''
      ? args.listDatabasesLoading
        ? 'loading'
        : 'ready'
      : boardScopeMatches
        ? boardData.status
        : 'loading';
  const boardError = boardScopeMatches ? boardData.error : null;
  const boardHasMore = boardScopeMatches && boardData.nextOffset !== null;
  const boardLoadingMore = boardScopeMatches && boardData.loadingMore;
  const boardMoreError = boardScopeMatches ? boardData.moreError : null;

  const visibleRef = useRef({
    nextOffset: boardData.nextOffset,
    status: boardStatus,
    loadingMore: boardLoadingMore,
  });
  visibleRef.current = {
    nextOffset: boardScopeMatches ? boardData.nextOffset : null,
    status: boardStatus,
    loadingMore: boardLoadingMore,
  };

  const loadMoreBoardRows = useCallback((): void => {
    const visible = visibleRef.current;
    const offset = visible.nextOffset;
    if (
      offset === null ||
      visible.loadingMore ||
      loadingMoreRef.current ||
      visible.status !== 'ready' ||
      dsRef.current === ''
    )
      return;
    const gen = genRef.current;
    const keyAtStart = boardKeyRef.current;
    loadingMoreRef.current = true;
    setBoardData((prev) =>
      prev.key === keyAtStart ? { ...prev, loadingMore: true, moreError: null } : prev,
    );
    loadRowsPage(clientRef.current, dsRef.current, sourceRef.current, {
      limit: ROWS_PAGE_SIZE,
      offset,
    }).then(
      (page) => {
        loadingMoreRef.current = false;
        if (!mountedRef.current || genRef.current !== gen || boardKeyRef.current !== keyAtStart)
          return;
        const isMalformedNextOffset =
          page.nextOffset !== null &&
          (!Number.isInteger(page.nextOffset) || page.nextOffset <= offset);
        setBoardData((prev) =>
          prev.key === keyAtStart
            ? {
                ...prev,
                rows: appendNewRows(prev.rows, page.rows),
                nextOffset: isMalformedNextOffset ? offset : page.nextOffset,
                loadingMore: false,
                moreError: isMalformedNextOffset ? INVALID_NEXT_OFFSET_MESSAGE : null,
              }
            : prev,
        );
      },
      (err: unknown) => {
        loadingMoreRef.current = false;
        if (!mountedRef.current || genRef.current !== gen || boardKeyRef.current !== keyAtStart)
          return;
        setBoardData((prev) =>
          prev.key === keyAtStart
            ? { ...prev, loadingMore: false, moreError: formatRequestError(err) }
            : prev,
        );
      },
    );
  }, []);

  const addLocalBoardRow = useCallback((row: DatabaseRowDto): void => {
    if (!mountedRef.current || dsRef.current === '') return;
    const keyAtCall = boardKeyRef.current;
    const addedSeq = ++opSeqRef.current;
    const previousItems =
      localAddedRef.current.key === keyAtCall ? localAddedRef.current.items : [];
    localAddedRef.current = {
      key: keyAtCall,
      items: [...previousItems.filter((item) => item.row.id !== row.id), { row, addedSeq }],
    };
    setBoardData((prev) =>
      prev.key === keyAtCall ? { ...prev, rows: appendNewRows(prev.rows, [row]) } : prev,
    );
  }, []);

  return {
    boardKey,
    boardRows,
    boardStatus,
    boardError,
    boardHasMore,
    boardLoadingMore,
    boardMoreError,
    loadMoreBoardRows,
    addLocalBoardRow,
  };
}
