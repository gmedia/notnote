import { useEffect, useRef } from 'react';
import type { ReactElement } from 'react';
import { createPortal } from 'react-dom';
import { savesOf } from '../cell-saves.js';
import type { RowHost } from '../open-row-model.js';
import { useOpenRow } from '../use-open-row.js';
import type { OpenRowOptions } from '../use-open-row.js';
import { RowHead } from './row-head.js';

export interface RowPageHeadProps extends Omit<OpenRowOptions, 'onGone'> {
  readonly host: RowHost;
  readonly slot: HTMLElement | null;
  readonly onOpenRelatedRow: (targetDataSourceId: string, rowId: string) => Promise<string | null>;
  /** The table may show older values, because it was hidden. */
  readonly onLeave: () => void;
}

/** The title and the columns of a row that is open as a full page. */
export function RowPageHead(props: RowPageHeadProps): ReactElement | null {
  const { host, slot, opened, columns, savesState, dataSourceId } = props;
  const { pageId } = opened;
  const open = useOpenRow({ ...props, onGone: () => host.onAccessEnded(pageId) });
  const name = columns.find(({ type }) => type === 'title')?.name;
  const title = name === undefined ? undefined : (open.row.values[name] ?? '');
  const { running } = savesOf(savesState, dataSourceId);
  const latest = useRef(props);
  latest.current = props;

  useEffect(() => {
    if (running === 0 && typeof title === 'string') latest.current.host.onTitle(pageId, title);
  }, [running, title, pageId]);

  useEffect(() => () => latest.current.onLeave(), []);

  if (slot === null) return null;
  return createPortal(
    <RowHead
      open={open}
      rows={props.rows}
      columns={columns}
      saves={props.saves}
      savesState={savesState}
      locked={props.locked}
      client={props.client}
      onOpenRelatedRow={props.onOpenRelatedRow}
      onEnter={() => {
        slot.closest('section')?.querySelector<HTMLElement>('.ProseMirror')?.focus();
      }}
    />,
    slot,
  );
}
