import { useEffect, useState } from 'react';
import type { ReactElement } from 'react';
import type { Editor } from '@tiptap/core';
import { BLOCK_KINDS, canTurnInto, kindOf } from '../../editor/block-kinds.js';
import type { BlockKind } from '../../editor/block-kinds.js';
import { selectedBlock } from '../../editor/block-tree.js';
import type { Block } from '../../editor/block-tree.js';
import { turnIntoCommand } from '../../editor/block-commands.js';
import {
  HIGHLIGHT_COLORS,
  INLINE_FORMATS,
  TEXT_COLORS,
  activeColor,
  activeLink,
  removeLink,
  setColor,
  toggleFormat,
} from '../../editor/inline-commands.js';
import type { ColorChoice } from '../../editor/inline-commands.js';
import { webUrl } from '@notnote/editor';
import { hasSelectedText } from '../../editor/slash-commands.js';
import { SLASH_COMMANDS } from '../../slash-menu.js';
import { COMMENT_KEYS } from './comment-surface.js';
import { Icon } from './icons.js';
import { LinkForm } from './link-form.js';
import { PopupMenu } from './popup-menu.js';
import type { PopupSection } from './popup-menu.js';
import { textBox, useClickOutside, useFloating, useFocusWithin } from './use-editor.js';

type Panel = 'link' | 'color' | 'kind';

export function kindLabel(kind: BlockKind): string {
  return SLASH_COMMANDS.find(({ id }) => id === kind)?.label ?? kind;
}

/** The kinds that a block can become, for a menu. */
export function kindSection(editor: Editor, block: Block, onDone: () => void): PopupSection {
  const current = kindOf(editor.state.doc, block);
  return {
    title: 'Turn into',
    items: BLOCK_KINDS.map((kind) => ({
      id: kind,
      label: kindLabel(kind),
      icon: kind,
      checked: kind === current,
      onSelect: () => {
        turnIntoCommand(editor, block, kind);
        onDone();
      },
    })),
  };
}

function colorSection(
  editor: Editor,
  title: string,
  choices: readonly ColorChoice[],
  onDone: () => void,
): PopupSection {
  const current = activeColor(editor);
  return {
    title,
    items: choices.map(({ color, label }) => ({
      id: color ?? 'default',
      label,
      checked: color === current,
      sample: (
        <span className="nn-color-sample" {...(color === null ? {} : { 'data-color': color })}>
          A
        </span>
      ),
      onSelect: () => {
        setColor(editor, color);
        onDone();
      },
    })),
  };
}

function LinkCard({ editor, href, onEdit }: { editor: Editor; href: string; onEdit: () => void }) {
  const url = webUrl(href);
  return (
    <div
      className="nn-link-card"
      role="group"
      aria-label="Link"
      data-testid="link-card"
      onMouseDown={(event) => event.preventDefault()}
    >
      <span className="nn-link-address" title={href}>
        {href}
      </span>
      {url === null ? null : (
        <a href={url} target="_blank" rel="noopener noreferrer nofollow">
          Open link
        </a>
      )}
      <button type="button" onClick={onEdit}>
        Edit link
      </button>
      <button type="button" onClick={() => removeLink(editor)}>
        Remove link
      </button>
    </div>
  );
}

/** The tools for selected text, and the address of the link at the cursor. */
export function BubbleToolbar({
  editor,
  onComment,
}: {
  readonly editor: Editor;
  readonly onComment: (() => void) | undefined;
}): ReactElement | null {
  const [panel, setPanel] = useState<Panel | null>(null);
  const isEditable = editor.isEditable;
  const hasText = isEditable && hasSelectedText(editor);
  const link = isEditable ? activeLink(editor) : null;
  const { from, to, empty } = editor.state.selection;
  const { ref, style } = useFloating<HTMLDivElement>({
    anchor: () => textBox(editor, from, to),
    prefer: 'above',
  });

  const hasFocus = useFocusWithin(editor, ref);

  // A panel belongs to one selection.
  useEffect(() => setPanel(null), [from, to, isEditable]);
  useClickOutside(ref, () => setPanel(null), panel !== null);
  useEffect(() => {
    const { dom } = editor.view;
    const onKeyDown = (event: KeyboardEvent): void => {
      const isLinkKey = (event.ctrlKey || event.metaKey) && !event.shiftKey && !event.altKey;
      if (!isLinkKey || event.key.toLowerCase() !== 'k' || !editor.isEditable) return;
      if (editor.state.selection.$from.parent.type.spec.code) return;
      event.preventDefault();
      setPanel('link');
    };
    dom.addEventListener('keydown', onKeyDown);
    return () => dom.removeEventListener('keydown', onKeyDown);
  }, [editor]);

  if (!isEditable || (panel === null && !hasFocus)) return null;
  if (!hasText && link === null && panel !== 'link') return null;

  const closeToText = (): void => {
    setPanel(null);
    editor.view.focus();
  };
  const toggle = (next: Panel): void => setPanel(panel === next ? null : next);
  const block = selectedBlock(editor.state, true);
  return (
    <div ref={ref} className="nn-floating nn-bubble" style={style}>
      {hasText ? (
        <div role="toolbar" aria-label="Selected text" data-testid="bubble-toolbar">
          {block !== null && canTurnInto(block) ? (
            <button
              type="button"
              aria-haspopup="menu"
              aria-expanded={panel === 'kind'}
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => toggle('kind')}
            >
              Turn into
            </button>
          ) : null}
          {INLINE_FORMATS.map(({ id, label, keys }) => (
            <button
              key={id}
              type="button"
              aria-label={label}
              aria-pressed={editor.isActive(id)}
              title={`${label} (${keys})`}
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => toggleFormat(editor, id)}
            >
              <Icon name={id} />
            </button>
          ))}
          <button
            type="button"
            aria-label="Set link"
            aria-pressed={link !== null}
            aria-expanded={panel === 'link'}
            title="Set link (Mod+K)"
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => toggle('link')}
          >
            <Icon name="link" />
          </button>
          <button
            type="button"
            aria-label="Set color"
            aria-haspopup="menu"
            aria-expanded={panel === 'color'}
            title="Set color"
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => toggle('color')}
          >
            <Icon name="color" />
          </button>
          {onComment === undefined ? null : (
            <button
              type="button"
              aria-label="Comment"
              title={`Comment (${COMMENT_KEYS})`}
              onMouseDown={(event) => event.preventDefault()}
              onClick={onComment}
            >
              <Icon name="comment" />
            </button>
          )}
        </div>
      ) : null}
      {panel === 'kind' && block !== null ? (
        <PopupMenu
          label="Turn into"
          testId="kind-menu"
          sections={[kindSection(editor, block, () => setPanel(null))]}
          onClose={closeToText}
        />
      ) : null}
      {panel === 'color' ? (
        <PopupMenu
          label="Color"
          testId="color-menu"
          sections={[
            colorSection(editor, 'Text color', TEXT_COLORS, () => setPanel(null)),
            colorSection(editor, 'Background color', HIGHLIGHT_COLORS, () => setPanel(null)),
          ]}
          onClose={closeToText}
        />
      ) : null}
      {panel === 'link' ? <LinkForm editor={editor} onClose={() => setPanel(null)} /> : null}
      {panel === null && link !== null && (empty || hasText) ? (
        <LinkCard editor={editor} href={link.href} onEdit={() => setPanel('link')} />
      ) : null}
    </div>
  );
}
