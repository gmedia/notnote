import { useEffect, useRef, useState } from 'react';
import type { ReactElement } from 'react';
import type { TrashFlow, TrashNotice } from '../use-trash.js';
import { Icon } from './icons.js';

/** How long `Undo` is offered. The time stands still while the pointer or the focus is on it. */
export const UNDO_OFFER_MS = 8_000;

const messageOf = (notice: TrashNotice): string =>
  notice.error ?? `“${notice.title}” was moved to the trash.`;

function Toast(props: { readonly notice: TrashNotice; readonly flow: TrashFlow }): ReactElement {
  const { notice, flow } = props;
  const undoRef = useRef<HTMLButtonElement>(null);
  const [isHovered, setIsHovered] = useState(false);
  const [hasFocus, setHasFocus] = useState(false);
  const isHeld = isHovered || hasFocus || notice.error !== null;

  useEffect(() => {
    if (notice.focusUndo && document.activeElement === document.body) undoRef.current?.focus();
  }, [notice.focusUndo]);

  useEffect(() => {
    if (isHeld) return;
    const timer = setTimeout(flow.expire, UNDO_OFFER_MS);
    return () => clearTimeout(timer);
  }, [isHeld]);

  return (
    <div
      className="nn-toast"
      data-testid="trash-toast"
      onPointerEnter={() => setIsHovered(true)}
      onPointerLeave={() => setIsHovered(false)}
      onFocus={() => setHasFocus(true)}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) setHasFocus(false);
      }}
      onKeyDown={(event) => {
        if (event.key !== 'Escape') return;
        event.preventDefault();
        flow.dismiss();
      }}
    >
      <p data-state={notice.error === null ? 'trashed' : 'undo-failed'}>{messageOf(notice)}</p>
      <button ref={undoRef} type="button" className="nn-toast-action" onClick={flow.undo}>
        Undo
      </button>
      <button
        type="button"
        className="nn-icon-button"
        aria-label="Dismiss message"
        onClick={flow.dismiss}
      >
        <Icon name="close" />
      </button>
    </div>
  );
}

export function TrashToast({ flow }: { readonly flow: TrashFlow }): ReactElement {
  const { notice } = flow;
  return (
    <>
      {/* Stays mounted, so that screen readers announce what appears in it. */}
      <p className="nn-visually-hidden" role="status">
        {notice === null ? '' : messageOf(notice)}
      </p>
      {notice === null ? null : <Toast key={notice.key} notice={notice} flow={flow} />}
    </>
  );
}
