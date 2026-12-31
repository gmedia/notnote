// @vitest-environment jsdom
import { act, createElement as h } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, describe, expect, it } from 'vitest';
import type { BoardDragEvent } from '../src/board-interaction.js';
import { BoardCard } from '../src/components/board-card.js';
import type { BoardCardProps } from '../src/components/board-card.js';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

function pointerEvent(type: string, clientX: number, clientY: number, pointerId = 1): MouseEvent {
  const event = new MouseEvent(type, {
    bubbles: true,
    cancelable: true,
    button: 0,
    clientX,
    clientY,
  });
  Object.defineProperty(event, 'pointerId', { value: pointerId });
  Object.defineProperty(event, 'pointerType', { value: 'mouse' });
  return event;
}

let root: Root | undefined;
let container: HTMLDivElement | undefined;

afterEach(async () => {
  if (root !== undefined) {
    await act(async () => {
      root?.unmount();
    });
  }
  container?.remove();
  root = undefined;
  container = undefined;
});

function renderCard(): { card: HTMLElement; events: BoardDragEvent[] } {
  const events: BoardDragEvent[] = [];
  const props: BoardCardProps = {
    row: { id: 'r1', pageId: 'p1', values: { Name: 'Task A', Stage: 'Todo' } },
    item: { title: 'Task A', values: [] },
    originKey: 'v:Todo',
    helpId: 'help',
    picked: false,
    dragging: false,
    editing: false,
    draft: '',
    onDraftChange: () => undefined,
    onCommitTitle: () => undefined,
    onOpenRow: () => undefined,
    onDragEvent: (event) => {
      events.push(event);
    },
  };
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root?.render(h(BoardCard, props));
  });
  const card = container.querySelector<HTMLElement>('[data-testid="board-card"]');
  if (card === null) throw new Error('Missing board card');
  return { card, events };
}

describe('BoardCard pointer session', () => {
  it('cancels an active drag when the window loses focus and stops listening', async () => {
    document.elementFromPoint = () => null;
    const { card, events } = renderCard();

    await act(async () => {
      card.dispatchEvent(pointerEvent('pointerdown', 10, 10));
      window.dispatchEvent(pointerEvent('pointermove', 80, 80));
    });
    expect(events[0]).toEqual({ type: 'drag-start', rowId: 'r1', originKey: 'v:Todo' });
    expect(events.some((event) => event.type === 'drag-over')).toBe(true);

    await act(async () => {
      window.dispatchEvent(new Event('blur'));
    });
    expect(events.at(-1)).toEqual({ type: 'cancel' });

    const countAfterBlur = events.length;
    await act(async () => {
      window.dispatchEvent(pointerEvent('pointermove', 120, 120));
      window.dispatchEvent(pointerEvent('pointerup', 120, 120));
    });
    expect(events).toHaveLength(countAfterBlur);
  });

  it('drops a pending pointer session on window blur without cancelling a drag that never started', async () => {
    const { card, events } = renderCard();

    await act(async () => {
      card.dispatchEvent(pointerEvent('pointerdown', 10, 10));
      window.dispatchEvent(new Event('blur'));
      window.dispatchEvent(pointerEvent('pointermove', 80, 80));
    });
    expect(events).toEqual([]);
  });
});
