import { useCallback, useEffect, useRef } from 'react';
import type {
  DragEvent,
  KeyboardEvent,
  MouseEvent as ReactMouseEvent,
  PointerEvent as ReactPointerEvent,
  ReactElement,
} from 'react';
import type { DatabaseRowDto } from '../database-client.js';
import type { OptionLabelView } from '../property-config.js';
import { OptionLabels } from './option-labels.js';
import { exceedsDragThreshold } from '../board-interaction.js';
import type { BoardDragEvent } from '../board-interaction.js';

export interface BoardCardValueView {
  readonly column: string;
  readonly text: string;
  readonly labels?: readonly OptionLabelView[] | undefined;
}

export interface BoardCardItemView {
  readonly title: string;
  readonly values: readonly BoardCardValueView[];
}

export interface BoardCardProps {
  readonly row: DatabaseRowDto;
  readonly item: BoardCardItemView;
  readonly originKey: string;
  readonly helpId: string;
  readonly picked: boolean;
  readonly dragging: boolean;
  readonly editing: boolean;
  readonly draft: string;
  readonly onDraftChange: (value: string) => void;
  readonly onCommitTitle: (fromKeyboard: boolean) => void;
  readonly onOpenRow: (row: DatabaseRowDto) => void;
  readonly onDragEvent: (event: BoardDragEvent) => void;
}

interface PointerSession {
  readonly pointerId: number;
  active: boolean;
  readonly stop: () => void;
}

function columnKeyAtPoint(clientX: number, clientY: number): string | null {
  if (typeof document === 'undefined') return null;
  const hit = document.elementFromPoint(clientX, clientY);
  if (hit === null) return null;
  const column = hit.closest('[data-testid="board-column"]');
  return column instanceof HTMLElement ? (column.dataset.columnKey ?? null) : null;
}

let removeDragClickGuard: (() => void) | null = null;

/** Swallows only the synthetic click at a drag's release point, even if the card remounts. */
function guardAfterDragEnd(clientX: number, clientY: number): void {
  removeDragClickGuard?.();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const disarm = (): void => {
    window.removeEventListener('click', onClick, true);
    if (timer !== undefined) clearTimeout(timer);
    if (removeDragClickGuard === disarm) removeDragClickGuard = null;
  };
  const onClick = (event: MouseEvent): void => {
    const atReleasePoint =
      Math.abs(event.clientX - clientX) <= 4 && Math.abs(event.clientY - clientY) <= 4;
    disarm();
    if (atReleasePoint) {
      event.stopPropagation();
      event.preventDefault();
    }
  };
  timer = setTimeout(disarm, 500);
  window.addEventListener('click', onClick, true);
  removeDragClickGuard = disarm;
}

export function BoardCard(props: BoardCardProps): ReactElement {
  const { row, item, originKey, editing } = props;
  const latestRef = useRef(props);
  latestRef.current = props;
  const sessionRef = useRef<PointerSession | null>(null);
  const focusOnMount = useCallback((element: HTMLInputElement | null) => {
    element?.focus();
  }, []);

  useEffect(() => {
    return () => {
      sessionRef.current?.stop();
      sessionRef.current = null;
    };
  }, []);

  const handleDragStart = (event: DragEvent<HTMLDivElement>): void => {
    event.stopPropagation();
    sessionRef.current?.stop();
    sessionRef.current = null;
    event.dataTransfer.effectAllowed = 'move';
    event.dataTransfer.setData('text/plain', row.id);
    props.onDragEvent({ type: 'drag-start', rowId: row.id, originKey });
  };

  const handleDragEnd = (event: DragEvent<HTMLDivElement>): void => {
    event.stopPropagation();
    guardAfterDragEnd(event.clientX, event.clientY);
    props.onDragEvent({ type: 'end' });
  };

  const handlePointerDown = (event: ReactPointerEvent<HTMLDivElement>): void => {
    if (latestRef.current.editing) return;
    if (event.pointerType === 'mouse' && event.button !== 0) return;
    if (
      event.target instanceof Element &&
      event.target.closest('button, input, textarea, select, a') !== null
    )
      return;
    sessionRef.current?.stop();
    const startX = event.clientX;
    const startY = event.clientY;
    const pointerId = event.pointerId;
    const rowId = row.id;
    const startOriginKey = originKey;
    const session: PointerSession = {
      pointerId,
      active: false,
      stop: () => {
        window.removeEventListener('pointermove', onMove, true);
        window.removeEventListener('pointerup', onUp, true);
        window.removeEventListener('pointercancel', onCancel, true);
        window.removeEventListener('blur', onBlur);
        if (sessionRef.current === session) sessionRef.current = null;
      },
    };
    function onMove(moveEvent: PointerEvent): void {
      if (moveEvent.pointerId !== session.pointerId) return;
      const { onDragEvent } = latestRef.current;
      if (!session.active) {
        if (!exceedsDragThreshold(startX, startY, moveEvent.clientX, moveEvent.clientY)) return;
        session.active = true;
        onDragEvent({ type: 'drag-start', rowId, originKey: startOriginKey });
      }
      onDragEvent({
        type: 'drag-over',
        columnKey: columnKeyAtPoint(moveEvent.clientX, moveEvent.clientY),
      });
    }
    function onUp(upEvent: PointerEvent): void {
      if (upEvent.pointerId !== session.pointerId) return;
      session.stop();
      if (!session.active) return;
      guardAfterDragEnd(upEvent.clientX, upEvent.clientY);
      latestRef.current.onDragEvent({
        type: 'drop',
        columnKey: columnKeyAtPoint(upEvent.clientX, upEvent.clientY),
      });
    }
    function onCancel(cancelEvent: PointerEvent): void {
      if (cancelEvent.pointerId !== session.pointerId) return;
      session.stop();
      if (!session.active) return;
      guardAfterDragEnd(cancelEvent.clientX, cancelEvent.clientY);
      latestRef.current.onDragEvent({ type: 'cancel' });
    }
    function onBlur(): void {
      session.stop();
      if (!session.active) return;
      latestRef.current.onDragEvent({ type: 'cancel' });
    }
    window.addEventListener('pointermove', onMove, true);
    window.addEventListener('pointerup', onUp, true);
    window.addEventListener('pointercancel', onCancel, true);
    window.addEventListener('blur', onBlur);
    sessionRef.current = session;
  };

  const handleClick = (event: ReactMouseEvent<HTMLDivElement>): void => {
    if (editing) return;
    if (event.target instanceof Element && event.target.closest('button, input, a') !== null)
      return;
    if (props.dragging) return;
    props.onOpenRow(row);
  };

  const handleInputKeyDown = (event: KeyboardEvent<HTMLInputElement>): void => {
    if (event.key === 'Enter' || event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      props.onCommitTitle(true);
    }
  };

  return (
    <div
      data-testid="board-card"
      data-row-id={row.id}
      className="nn-board-card"
      tabIndex={0}
      draggable={!editing}
      aria-describedby={props.helpId}
      data-picked={props.picked ? 'true' : 'false'}
      data-dragging={props.dragging ? 'true' : 'false'}
      onDragStart={handleDragStart}
      onDragEnd={handleDragEnd}
      onPointerDown={handlePointerDown}
      onClick={handleClick}
    >
      {editing ? (
        <div className="nn-board-title-edit" onClick={(e) => e.stopPropagation()}>
          <input
            ref={focusOnMount}
            type="text"
            data-testid="board-card-title-input"
            aria-label="Card title"
            value={props.draft}
            onChange={(e) => props.onDraftChange(e.currentTarget.value)}
            onKeyDown={handleInputKeyDown}
            onBlur={() => props.onCommitTitle(false)}
          />
        </div>
      ) : (
        <>
          <div data-testid="board-card-title" className="nn-board-card-title">
            {item.title || 'Untitled'}
          </div>
          {item.values.length > 0 ? (
            <div className="nn-board-card-values">
              {item.values.map((value) => (
                <div
                  key={value.column}
                  data-testid="board-card-value"
                  data-column={value.column}
                  className="nn-board-card-value"
                >
                  {value.labels === undefined || value.labels.length === 0 ? (
                    value.text
                  ) : (
                    <OptionLabels labels={value.labels} />
                  )}
                </div>
              ))}
            </div>
          ) : null}
        </>
      )}
    </div>
  );
}
