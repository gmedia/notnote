import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { KeyboardEvent as ReactKeyboardEvent, ReactElement } from 'react';
import { createPortal } from 'react-dom';
import { formatRequestError } from '../api.js';
import {
  NO_VALUE_LABEL,
  UNGROUPED_COLUMN_KEY,
  boardCardItemForRow,
  boardColumnKeyForRow,
  boardGroupSelection,
  boardOptionNames,
  buildBoardColumns,
} from '../board-model.js';
import {
  boardNewRowValues,
  planBoardColumnMove,
  planBoardTitleSave,
  boardStoredTitle,
} from '../board-moves.js';
import { IDLE_BOARD_DRAG, reduceBoardDrag } from '../board-interaction.js';
import type { BoardDragContext, BoardDragEvent, BoardDragState } from '../board-interaction.js';
import { boardFailureScopesFor } from '../board-failures.js';
import { rowLabel } from '../bulk-rows.js';
import type { CellFailure, CellSaves, CellSavesState } from '../cell-saves.js';
import { showNewerValues, valuesForOrigin } from '../cell-saves.js';
import type { ColumnChange } from '../column-edit.js';
import type { DatabaseClient, DatabasePropertyDto, DatabaseRowDto } from '../database-client.js';
import { neighbourRows, openRowAsFullPage } from '../open-row-model.js';
import type { RowHost } from '../open-row-model.js';
import type { RowsSource } from '../rows-source.js';
import { useBoardRows } from '../use-board-rows.js';
import { visibleColumnsFor } from '../view-tabs-model.js';
import { CellSaveFailures } from './cell-save-failures.js';
import { DatabaseBoard } from './database-board.js';
import { RowPanel } from './row-panel.js';

export interface DatabaseBoardSectionProps {
  readonly client: DatabaseClient;
  readonly workspaceId: string;
  readonly subject: string;
  readonly dataSourceId: string;
  readonly scopeKey: string;
  readonly source: RowsSource;
  readonly sourceKey: string;
  readonly refreshSeq: number;
  readonly listDatabasesLoading: boolean;
  readonly columns: readonly DatabasePropertyDto[];
  readonly hiddenColumns: readonly string[];
  readonly layoutGroupBy: string | undefined;
  readonly saves: CellSaves;
  readonly savesState: CellSavesState;
  readonly columnChange: ColumnChange | null;
  readonly locked: boolean;
  readonly rowHost: RowHost | undefined;
  readonly onOpenRelatedRow: (targetDataSourceId: string, rowId: string) => Promise<string | null>;
  readonly startAddingRow: () => (row: DatabaseRowDto) => boolean;
  readonly onGroupBy: (name: string) => void;
  readonly onRefresh: () => void;
}

type TitleEditor = {
  readonly scope: string;
  readonly boardKey: string;
  readonly dataSourceId: string;
  readonly rowId: string;
  readonly rowLabel: string;
  readonly titleName: string | undefined;
  readonly storedTitle: unknown;
  readonly draft: string;
};

const EMPTY_COLLAPSED: ReadonlySet<string> = new Set();
const ROW_GONE = 'The open row was closed. It was deleted, or you no longer have access to it.';
const noop = (): void => undefined;

export function DatabaseBoardSection(props: DatabaseBoardSectionProps): ReactElement {
  const {
    client,
    dataSourceId,
    scopeKey,
    saves,
    savesState,
    columns,
    hiddenColumns,
    locked,
    rowHost,
  } = props;
  const {
    boardKey,
    boardRows,
    boardStatus,
    boardError,
    boardHasMore,
    boardLoadingMore,
    boardMoreError,
    loadMoreBoardRows,
    addLocalBoardRow,
  } = useBoardRows({
    active: true,
    dataSourceId,
    scopeKey,
    source: props.source,
    sourceKey: props.sourceKey,
    refreshSeq: props.refreshSeq,
    listDatabasesLoading: props.listDatabasesLoading,
    client,
  });

  const [collapsedState, setCollapsedState] = useState<{
    readonly scope: string;
    readonly keys: ReadonlySet<string>;
  }>({ scope: '', keys: EMPTY_COLLAPSED });
  const [addState, setAddState] = useState<{
    readonly boardKey: string;
    readonly columnKey: string;
  } | null>(null);
  const [addErrorState, setAddErrorState] = useState<{
    readonly boardKey: string;
    readonly message: string;
  } | null>(null);
  const [titleEditorsState, setTitleEditorsState] = useState<ReadonlyMap<string, TitleEditor>>(
    () => new Map(),
  );
  const titleEditorsRef = useRef<ReadonlyMap<string, TitleEditor>>(new Map());
  const [dragState, setDragState] = useState<BoardDragState>(IDLE_BOARD_DRAG);
  const dragRef = useRef<BoardDragState>(IDLE_BOARD_DRAG);
  const [announcement, setAnnouncement] = useState('');
  const [openState, setOpenState] = useState<{
    readonly scope: string;
    readonly row: DatabaseRowDto;
  } | null>(null);
  const [openNoticeState, setOpenNoticeState] = useState<{
    readonly boardKey: string;
    readonly message: string;
  } | null>(null);
  const failureScopes = boardFailureScopesFor(saves);
  const mountedRef = useRef(true);
  const scopeKeyRef = useRef(scopeKey);
  scopeKeyRef.current = scopeKey;
  const boardKeyRef = useRef(boardKey);
  boardKeyRef.current = boardKey;
  const openRowRef = useRef<DatabaseRowDto | null>(null);
  const openPlaceRef = useRef(0);
  const boardRootRef = useRef<HTMLDivElement | null>(null);
  const focusKeeperRowIdRef = useRef<string | null>(null);

  useLayoutEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    dragRef.current = IDLE_BOARD_DRAG;
    setDragState(IDLE_BOARD_DRAG);
    setAnnouncement('');
  }, [boardKey]);

  useEffect(() => {
    focusKeeperRowIdRef.current = null;
  }, [scopeKey]);

  useEffect(() => {
    const onFocusIn = (event: FocusEvent): void => {
      const root = boardRootRef.current;
      const target = event.target;
      if (!(target instanceof Element) || root === null || !root.contains(target)) {
        focusKeeperRowIdRef.current = null;
        return;
      }
      const card = target.closest('[data-testid="board-card"]');
      focusKeeperRowIdRef.current =
        card instanceof HTMLElement ? (card.dataset.rowId ?? null) : null;
    };
    const onPointerDown = (event: PointerEvent): void => {
      const root = boardRootRef.current;
      if (root !== null && event.target instanceof Node && !root.contains(event.target)) {
        focusKeeperRowIdRef.current = null;
      }
    };
    document.addEventListener('focusin', onFocusIn, true);
    document.addEventListener('pointerdown', onPointerDown, true);
    return () => {
      document.removeEventListener('focusin', onFocusIn, true);
      document.removeEventListener('pointerdown', onPointerDown, true);
    };
  }, []);

  useLayoutEffect(() => {
    const rowId = focusKeeperRowIdRef.current;
    const root = boardRootRef.current;
    if (rowId === null || root === null || titleEditorsState.has(scopeKey) || openState !== null)
      return;
    const card = root.querySelector<HTMLElement>(
      `[data-testid="board-card"][data-row-id="${CSS.escape(rowId)}"]`,
    );
    if (card !== null && document.activeElement !== card) card.focus({ preventScroll: true });
  });

  const setTitleEditors = (next: ReadonlyMap<string, TitleEditor>): void => {
    titleEditorsRef.current = next;
    setTitleEditorsState(next);
  };

  const removeTitleEditor = (scope: string, rowId: string): void => {
    const current = titleEditorsRef.current.get(scope);
    if (current === undefined || current.rowId !== rowId) return;
    const next = new Map(titleEditorsRef.current);
    next.delete(scope);
    setTitleEditors(next);
  };

  const putTitleEditor = (editor: TitleEditor): void => {
    const next = new Map(titleEditorsRef.current);
    next.set(editor.scope, editor);
    setTitleEditors(next);
  };

  const titleProp = columns.find((column) => column.type === 'title');
  const titleName = titleProp?.name;
  const selection = boardGroupSelection(columns, boardRows, props.layoutGroupBy);
  const groupBy = selection.groupBy;
  const groupProp = columns.find((column) => column.name === groupBy);
  const groupType = groupProp?.type;
  const groupNames = selection.names;
  const optionNames = useMemo(() => boardOptionNames(groupProp, groupBy), [groupProp, groupBy]);

  const boardValues = valuesForOrigin(savesState, boardKey);
  const shownRows = useMemo(
    () => showNewerValues(boardRows, boardValues),
    [boardRows, boardValues],
  );
  const builtColumns = useMemo(
    () =>
      buildBoardColumns(shownRows, groupBy, {
        optionNames,
        ungroupedLabel: NO_VALUE_LABEL,
        alwaysShowUngrouped: groupType !== 'checkbox' && groupType !== 'title',
      }),
    [shownRows, groupBy, optionNames, groupType],
  );
  const visibleColumns = useMemo(
    () => visibleColumnsFor(columns, hiddenColumns),
    [columns, hiddenColumns],
  );

  const collapsedKeys = collapsedState.scope === scopeKey ? collapsedState.keys : EMPTY_COLLAPSED;
  const editor = titleEditorsState.get(scopeKey) ?? null;
  const openRowState = openState?.scope === scopeKey ? openState.row : null;
  const openRow = openRowState;
  openRowRef.current = openRow;
  const openIndex = openRow === null ? -1 : shownRows.findIndex((row) => row.id === openRow.id);
  if (openIndex !== -1) openPlaceRef.current = openIndex;

  const cardItem = (row: DatabaseRowDto) => boardCardItemForRow(row, visibleColumns, titleName);
  const titleOf = (rowId: string): string => {
    const row = shownRows.find((item) => item.id === rowId);
    return row === undefined ? rowId : cardItem(row).title || 'Untitled';
  };
  const columnLabelOf = (key: string): string =>
    builtColumns.find((column) => column.key === key)?.label ??
    (key === UNGROUPED_COLUMN_KEY ? NO_VALUE_LABEL : key);

  const performMove = (rowId: string, targetKey: string): void => {
    const row = shownRows.find((item) => item.id === rowId);
    if (row === undefined) return;
    const change = planBoardColumnMove({
      dataSourceId,
      row,
      groupBy,
      groupType,
      targetKey,
      rowLabel: rowLabel(row, columns),
    });
    if (change !== null) {
      saves.save(failureScopes.noteSave(change, boardKey));
    }
  };

  const applyDragEvent = (event: BoardDragEvent): void => {
    if (
      event.type === 'drop' &&
      dragRef.current.phase !== 'dragging' &&
      event.rowId !== undefined
    ) {
      const draggedRow = shownRows.find((item) => item.id === event.rowId);
      if (draggedRow !== undefined) {
        const started = reduceBoardDrag(
          dragRef.current,
          {
            type: 'drag-start',
            rowId: draggedRow.id,
            originKey: boardColumnKeyForRow(draggedRow, groupBy),
          },
          { columns: builtColumns, titleOf },
        );
        dragRef.current = started.state;
      }
    }
    const context: BoardDragContext = { columns: builtColumns, titleOf };
    const result = reduceBoardDrag(dragRef.current, event, context);
    if (result.state !== dragRef.current) {
      dragRef.current = result.state;
      setDragState(result.state);
    }
    if (result.announcement !== '') setAnnouncement(result.announcement);
    if (result.move !== null) performMove(result.move.rowId, result.move.targetKey);
  };

  const handleKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>): void => {
    if (event.defaultPrevented) return;
    const { key } = event;
    if (key === 'Escape' && dragRef.current.phase === 'picked') {
      event.preventDefault();
      applyDragEvent({ type: 'key', key: 'Escape' });
      return;
    }
    if (
      event.target instanceof Element &&
      event.target.closest('button, input, textarea, select, a') !== null
    )
      return;
    if (key === ' ' || key === 'Spacebar' || key === 'Space') {
      if (dragRef.current.phase === 'picked') {
        const pickedId = dragRef.current.rowId;
        event.preventDefault();
        applyDragEvent({ type: 'key', key: ' ' });
        focusKeeperRowIdRef.current = pickedId;
        return;
      }
      if (!(event.target instanceof Element)) return;
      const cardElement = event.target.closest('[data-testid="board-card"]');
      if (!(cardElement instanceof HTMLElement)) return;
      const rowId = cardElement.dataset.rowId;
      if (rowId === undefined) return;
      const row = shownRows.find((item) => item.id === rowId);
      if (row === undefined) return;
      event.preventDefault();
      applyDragEvent({ type: 'pick-up', rowId, originKey: boardColumnKeyForRow(row, groupBy) });
      return;
    }
    if (dragRef.current.phase !== 'picked') return;
    if (key === 'ArrowLeft' || key === 'ArrowRight' || key === 'ArrowUp' || key === 'ArrowDown') {
      event.preventDefault();
      applyDragEvent({ type: 'key', key });
    }
  };

  const originForDraft = (current: TitleEditor): string =>
    current.scope === scopeKeyRef.current ? boardKeyRef.current : current.boardKey;

  const reportLostDraft = (current: TitleEditor, reason: string): void => {
    if (current.draft === '') return;
    const failureCell = {
      dataSourceId: current.dataSourceId,
      rowId: current.rowId,
      rowLabel: current.rowLabel,
      column: current.titleName ?? 'Title',
      draft: { text: current.draft, labels: [] },
    };
    saves.report(failureScopes.noteSave(failureCell, originForDraft(current)), reason);
  };

  const commitTitleDraft = (current: TitleEditor, fromKeyboard: boolean): void => {
    removeTitleEditor(current.scope, current.rowId);
    if (current.titleName === undefined) {
      reportLostDraft(current, 'the title column is missing');
      if (fromKeyboard) focusKeeperRowIdRef.current = current.rowId;
      return;
    }
    const plan = planBoardTitleSave({
      dataSourceId: current.dataSourceId,
      rowId: current.rowId,
      titleName: current.titleName,
      draftText: current.draft,
      storedTitle: current.storedTitle,
      rowLabel: current.rowLabel,
    });
    const origin = originForDraft(current);
    if (!plan.ok) {
      const failureCell = {
        dataSourceId: current.dataSourceId,
        rowId: current.rowId,
        rowLabel: current.rowLabel,
        column: current.titleName,
        draft: { text: current.draft, labels: [] },
      };
      saves.report(failureScopes.noteSave(failureCell, origin), plan.message);
      if (fromKeyboard) focusKeeperRowIdRef.current = current.rowId;
      return;
    }
    if (plan.change !== null) {
      saves.save(failureScopes.noteSave(plan.change, origin));
    }
    if (fromKeyboard) focusKeeperRowIdRef.current = current.rowId;
  };

  const openTitleEditor = (next: TitleEditor): void => {
    const existing = titleEditorsRef.current.get(next.scope);
    if (existing !== undefined) {
      const sameDraft = existing.rowId === next.rowId && existing.draft === next.draft;
      if (!sameDraft && existing.draft !== '') commitTitleDraft(existing, false);
      else removeTitleEditor(existing.scope, existing.rowId);
    }
    putTitleEditor(next);
  };

  const handleNewInColumn = async (columnKey: string): Promise<void> => {
    const addingHere = addState?.boardKey === boardKey ? addState.columnKey : null;
    if (dataSourceId === '' || addingHere !== null || locked) return;
    const scopeAtStart = scopeKey;
    const boardKeyAtStart = boardKey;
    const addToTable = props.startAddingRow();
    setAddState({ boardKey: boardKeyAtStart, columnKey });
    setAddErrorState(null);
    try {
      const values = boardNewRowValues(columns, groupBy, groupType, columnKey);
      const created = await client.addRow(dataSourceId, values);
      if (!mountedRef.current || scopeKeyRef.current !== scopeAtStart) return;
      addToTable(created);
      if (boardKeyRef.current !== boardKeyAtStart) return;
      addLocalBoardRow(created);
      openTitleEditor({
        scope: scopeAtStart,
        boardKey: boardKeyAtStart,
        dataSourceId,
        rowId: created.id,
        rowLabel: rowLabel(created, columns),
        titleName,
        storedTitle: boardStoredTitle(created, titleName),
        draft: '',
      });
      setAnnouncement(`New card added to ${columnLabelOf(columnKey)}. Type its title.`);
    } catch (err) {
      if (mountedRef.current && boardKeyRef.current === boardKeyAtStart) {
        setAddErrorState({ boardKey: boardKeyAtStart, message: formatRequestError(err) });
      }
    } finally {
      if (mountedRef.current) {
        setAddState((prev) =>
          prev?.boardKey === boardKeyAtStart && prev.columnKey === columnKey ? null : prev,
        );
      }
    }
  };

  const handleDraftChange = (value: string): void => {
    const current = titleEditorsRef.current.get(scopeKeyRef.current);
    if (current === undefined) return;
    putTitleEditor({ ...current, draft: value });
  };

  const commitTitle = (fromKeyboard: boolean): void => {
    const current = titleEditorsRef.current.get(scopeKeyRef.current);
    if (current === undefined) return;
    commitTitleDraft(current, fromKeyboard);
  };

  useEffect(() => {
    if (boardStatus !== 'ready') return;
    const current = titleEditorsRef.current.get(scopeKey);
    if (current === undefined) return;
    if (shownRows.some((row) => row.id === current.rowId)) return;
    removeTitleEditor(current.scope, current.rowId);
    reportLostDraft(current, 'the row is no longer shown');
  }, [boardStatus, scopeKey, shownRows, saves, failureScopes]);

  useLayoutEffect(
    () => () => {
      for (const current of titleEditorsRef.current.values()) {
        reportLostDraft(current, 'the board was closed');
      }
      titleEditorsRef.current = new Map();
    },
    [saves, failureScopes],
  );

  const handleOpenRow = (row: DatabaseRowDto): void => {
    focusKeeperRowIdRef.current = null;
    setOpenState({ scope: scopeKey, row });
    setOpenNoticeState(null);
  };

  const closeOpenRow = (): void => {
    const closingId = openRow?.id;
    setOpenState(null);
    setOpenNoticeState(null);
    if (closingId !== undefined) focusKeeperRowIdRef.current = closingId;
  };

  const openFullPage = async (row: DatabaseRowDto): Promise<void> => {
    const scopeAtStart = scopeKey;
    const boardKeyAtStart = boardKey;
    const isWanted = (): boolean =>
      mountedRef.current &&
      scopeKeyRef.current === scopeAtStart &&
      boardKeyRef.current === boardKeyAtStart &&
      openRowRef.current?.id === row.id;
    await openRowAsFullPage({
      host: rowHost,
      located: { dataSourceId, row },
      isWanted,
      onOpened: () => {
        setOpenNoticeState(null);
        setOpenState(null);
      },
      onNotOpened: (message) => setOpenNoticeState({ boardKey: boardKeyAtStart, message }),
    });
  };

  const canEditFailure = (failure: CellFailure): boolean =>
    titleName !== undefined &&
    failure.column === titleName &&
    shownRows.some((row) => row.id === failure.rowId);

  const editFailure = (failure: CellFailure): void => {
    if (!canEditFailure(failure)) return;
    const row = shownRows.find((item) => item.id === failure.rowId);
    openTitleEditor({
      scope: scopeKey,
      boardKey,
      dataSourceId,
      rowId: failure.rowId,
      rowLabel: row === undefined ? failure.rowLabel : rowLabel(row, columns),
      titleName,
      storedTitle: row === undefined ? undefined : boardStoredTitle(row, titleName),
      draft: failure.draft.text,
    });
    saves.dismiss(failure.id);
  };

  const boardFailures = failureScopes
    .forBoard(savesState, boardKey, dataSourceId)
    .filter((failure) => failure.rowId !== openRow?.id);
  const addError = addErrorState?.boardKey === boardKey ? addErrorState.message : null;
  const openNotice = openNoticeState?.boardKey === boardKey ? openNoticeState.message : null;

  const addingColumn = addState?.boardKey === boardKey ? addState.columnKey : null;
  const pickedRowId = dragState.phase === 'picked' ? dragState.rowId : null;
  const draggingRowId = dragState.phase === 'dragging' ? dragState.rowId : null;
  const dropTargetKey = dragState.phase !== 'idle' ? dragState.targetKey : null;

  const panelNode =
    openRow !== null && dataSourceId !== '' ? (
      <RowPanel
        client={client}
        workspaceId={props.workspaceId}
        subject={props.subject}
        dataSourceId={dataSourceId}
        opened={openRow}
        rows={shownRows}
        columns={columns}
        columnChange={props.columnChange}
        saves={saves}
        savesState={savesState}
        saveOrigin={boardKey}
        locked={locked}
        neighbours={neighbourRows(shownRows, openRow.id, openPlaceRef.current)}
        onMove={(row) => setOpenState({ scope: scopeKey, row })}
        onClose={closeOpenRow}
        onGone={() => {
          setOpenState(null);
          setOpenNoticeState({ boardKey, message: ROW_GONE });
        }}
        onOpenPage={(row) => void openFullPage(row)}
        onOpenRelatedRow={props.onOpenRelatedRow}
        onAccessEnded={rowHost?.onAccessEnded ?? noop}
      />
    ) : null;
  const sideSlot = rowHost?.sideSlot ?? null;
  const panelSlot =
    panelNode === null ? null : sideSlot !== null ? (
      createPortal(panelNode, sideSlot)
    ) : (
      <div className="nn-board-row-panel-slot" key="panel-fallback">
        {panelNode}
      </div>
    );

  return (
    <DatabaseBoard
      rootRef={boardRootRef}
      rowsCount={shownRows.length}
      status={boardStatus}
      error={boardError}
      groupNames={groupNames}
      groupBy={groupBy}
      onGroupBy={props.onGroupBy}
      onRefresh={props.onRefresh}
      columns={builtColumns.map((column) => ({
        key: column.key,
        label: column.label,
        rows: column.rows,
        collapsed: collapsedKeys.has(column.key),
      }))}
      cardItem={cardItem}
      originKeyOf={(row) => boardColumnKeyForRow(row, groupBy)}
      pickedRowId={pickedRowId}
      draggingRowId={draggingRowId}
      dropTargetKey={dropTargetKey}
      editingRowId={editor?.rowId ?? null}
      draft={editor?.draft ?? ''}
      addDisabled={locked || addingColumn !== null || dataSourceId === ''}
      hasMore={boardHasMore}
      loadingMore={boardLoadingMore}
      moreError={boardMoreError}
      announcement={announcement}
      notices={
        <>
          {boardFailures.length > 0 ? (
            <CellSaveFailures
              failures={boardFailures}
              canEdit={canEditFailure}
              onEdit={editFailure}
              onDismiss={(id) => saves.dismiss(id)}
            />
          ) : null}
          {addError !== null ? (
            <div role="alert" data-testid="board-add-error">
              {addError}
            </div>
          ) : null}
          {openNotice !== null ? (
            <div role="status" className="nn-board-notice" data-testid="board-open-notice">
              {openNotice}
            </div>
          ) : null}
          {panelSlot}
        </>
      }
      onToggleColumn={(key) => {
        setCollapsedState((prev) => {
          const base = prev.scope === scopeKey ? prev.keys : EMPTY_COLLAPSED;
          const next = new Set(base);
          if (next.has(key)) next.delete(key);
          else next.add(key);
          return { scope: scopeKey, keys: next };
        });
      }}
      onNewInColumn={(key) => void handleNewInColumn(key)}
      onLoadMore={loadMoreBoardRows}
      onOpenRow={handleOpenRow}
      onDraftChange={handleDraftChange}
      onCommitTitle={commitTitle}
      onDragEvent={applyDragEvent}
      onKeyDown={handleKeyDown}
    />
  );
}
