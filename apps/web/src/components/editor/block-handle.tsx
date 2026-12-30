import { useEffect, useRef, useState } from 'react';
import type { ReactElement, RefObject } from 'react';
import type { Editor } from '@tiptap/core';
import { canMoveBlock } from '../../editor/block-moves.js';
import { canTurnInto } from '../../editor/block-kinds.js';
import { findAgain, selectedBlock } from '../../editor/block-tree.js';
import type { Block } from '../../editor/block-tree.js';
import {
  deleteBlockCommand,
  duplicateBlockCommand,
  moveBlockCommand,
} from '../../editor/block-commands.js';
import { blockAtPoint, blockElement } from '../../editor/drop-target.js';
import { Icon } from './icons.js';
import { kindSection } from './bubble-toolbar.js';
import { PopupMenu } from './popup-menu.js';
import type { PopupSection } from './popup-menu.js';
import { useBlockDrag } from './use-block-drag.js';
import { useClickOutside, useFloating } from './use-editor.js';

interface BlockHandleProps {
  readonly editor: Editor;
  /** The element around the editor. The pointer is followed in it. */
  readonly area: RefObject<HTMLElement | null>;
  /** Counts up to open the menu of the block with the cursor. */
  readonly openRequest?: number;
}

function actionSection(editor: Editor, block: Block, onDone: () => void): PopupSection {
  const { doc } = editor.state;
  const action = (run: () => void) => () => {
    run();
    onDone();
  };
  return {
    title: 'Block',
    items: [
      {
        id: 'move-up',
        label: 'Move up',
        icon: 'up',
        hint: 'Mod+Shift+↑',
        disabled: !canMoveBlock(doc, block, 'up'),
        onSelect: action(() => moveBlockCommand(editor, block, 'up')),
      },
      {
        id: 'move-down',
        label: 'Move down',
        icon: 'down',
        hint: 'Mod+Shift+↓',
        disabled: !canMoveBlock(doc, block, 'down'),
        onSelect: action(() => moveBlockCommand(editor, block, 'down')),
      },
      {
        id: 'duplicate',
        label: 'Duplicate',
        icon: 'duplicate',
        hint: 'Mod+D',
        onSelect: action(() => duplicateBlockCommand(editor, block)),
      },
      {
        id: 'delete',
        label: 'Delete',
        icon: 'delete',
        onSelect: action(() => deleteBlockCommand(editor, block)),
      },
    ],
  };
}

export function BlockHandle({
  editor,
  area,
  openRequest = 0,
}: BlockHandleProps): ReactElement | null {
  const [hovered, setHovered] = useState<Block | null>(null);
  const [menuBlock, setMenuBlock] = useState<Block | null>(null);
  const button = useRef<HTMLButtonElement>(null);
  const { isEditable } = editor;
  const menu = menuBlock === null ? null : findAgain(editor.state.doc, menuBlock);
  const block =
    menu ??
    (hovered === null ? null : findAgain(editor.state.doc, hovered)) ??
    selectedBlock(editor.state);

  useEffect(() => {
    const element = area.current;
    if (element === null || !isEditable) return;
    const onMove = ({ clientX, clientY, target: over, buttons }: PointerEvent): void => {
      // While the pointer is on the handle or selects text, the handle stays where it is.
      if (buttons !== 0 || !(over instanceof Node) || button.current?.contains(over)) return;
      const box = editor.view.dom.getBoundingClientRect();
      if (clientY < box.top || clientY > box.bottom) return;
      setHovered(blockAtPoint(editor.view, clientX, clientY));
    };
    const onLeave = (): void => setHovered(null);
    element.addEventListener('pointermove', onMove);
    element.addEventListener('pointerleave', onLeave);
    return () => {
      element.removeEventListener('pointermove', onMove);
      element.removeEventListener('pointerleave', onLeave);
    };
  }, [editor, area, isEditable]);

  useEffect(() => {
    const { dom } = editor.view;
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== '/' || !(event.ctrlKey || event.metaKey) || !editor.isEditable) return;
      event.preventDefault();
      setMenuBlock(selectedBlock(editor.state));
    };
    // The next key belongs to the text, so the handle goes back to the cursor.
    const onInput = (): void => setHovered(null);
    dom.addEventListener('keydown', onKeyDown);
    dom.addEventListener('input', onInput);
    return () => {
      dom.removeEventListener('keydown', onKeyDown);
      dom.removeEventListener('input', onInput);
    };
  }, [editor]);

  useEffect(() => {
    if (!isEditable) setMenuBlock(null);
  }, [isEditable]);
  const servedRequest = useRef(openRequest);
  useEffect(() => {
    if (openRequest === servedRequest.current) return;
    servedRequest.current = openRequest;
    setMenuBlock(selectedBlock(editor.state));
  }, [openRequest, editor]);

  const drag = useBlockDrag(editor, {
    onStart: () => setMenuBlock(null),
    onDrop: () => setHovered(null),
  });
  const { target } = drag;

  const { ref, style } = useFloating<HTMLDivElement>({
    anchor: () => button.current?.getBoundingClientRect() ?? null,
    prefer: 'below',
  });
  const closeMenu = (): void => setMenuBlock(null);
  useClickOutside(
    ref,
    () => {
      // The click on the handle closes the menu itself.
      if (button.current?.matches(':hover') !== true) closeMenu();
    },
    menu !== null,
  );

  const areaBox = area.current?.getBoundingClientRect();
  const element = block === null ? null : blockElement(editor.view, block.pos);
  if (!isEditable || block === null || element === null || areaBox === undefined) return null;
  const box = element.getBoundingClientRect();
  // The marker of an item is left of its box.
  const isItem = block.node.type.name === 'listItem';
  const handleStyle = {
    top: box.top - areaBox.top,
    left: Math.max(box.left - areaBox.left - (isItem ? 46 : 26), 0),
  };

  return (
    <>
      <button
        ref={button}
        type="button"
        className="nn-block-handle"
        style={handleStyle}
        data-testid="block-handle"
        aria-label="Block actions"
        aria-haspopup="menu"
        aria-expanded={menu !== null}
        title="Drag to move, click for actions (Mod+/)"
        onMouseDown={(event) => event.preventDefault()}
        onPointerDown={(event) => drag.start(event, block)}
        onPointerMove={drag.move}
        onPointerUp={() => drag.end(true)}
        onPointerCancel={() => drag.end(false)}
        onClick={() => {
          if (!drag.takeWasDragged()) setMenuBlock(menu === null ? block : null);
        }}
      >
        <Icon name="handle" />
      </button>
      {target !== null ? (
        <div
          className="nn-drop-line"
          data-testid="drop-line"
          style={{
            top: target.line.top - areaBox.top,
            left: target.line.left - areaBox.left,
            width: target.line.width,
          }}
        />
      ) : null}
      {menu !== null ? (
        <div ref={ref} className="nn-floating nn-block-sheet" style={style}>
          <PopupMenu
            label="Block actions"
            testId="block-menu"
            sections={[
              actionSection(editor, menu, closeMenu),
              ...(canTurnInto(menu) ? [kindSection(editor, menu, closeMenu)] : []),
            ]}
            onClose={() => {
              closeMenu();
              editor.view.focus();
            }}
          />
        </div>
      ) : null}
    </>
  );
}
