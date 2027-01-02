import { useEffect, useRef, useState } from 'react';
import type { ReactElement } from 'react';
import type { Editor } from '@tiptap/core';
import { isInTable } from '@tiptap/pm/tables';
import { SLASH_GROUPS, filterSlashCommands } from '../../slash-menu.js';
import type { SlashCommand, SlashCommandId } from '../../slash-menu.js';
import { columnAround } from '../../editor/columns.js';
import { filesOf } from '../../editor/file-handling.js';
import { readTrigger, runSlashCommand } from '../../editor/slash-commands.js';
import type { SlashRequest } from '../../editor/slash-commands.js';
import { Icon } from './icons.js';
import { textBox, useFloating } from './use-editor.js';

interface SlashMenuProps {
  readonly editor: Editor;
  readonly canCreatePage: boolean;
  readonly onRequest: (request: SlashRequest) => void;
}

interface Trigger {
  readonly from: number;
  readonly query: string;
}

function currentTrigger(editor: Editor): Trigger | null {
  const { active, query, triggerLength } = readTrigger(editor);
  return active ? { from: editor.state.selection.from - triggerLength, query } : null;
}

const sameTrigger = (a: Trigger | null, b: Trigger | null): boolean =>
  a?.from === b?.from && a?.query === b?.query;

const itemId = (id: SlashCommandId): string => `nn-slash-${id}`;

/** The focus stays in the text, so the keys are taken before the editor gets them. */
export function SlashMenu(props: SlashMenuProps): ReactElement | null {
  const { editor, canCreatePage, onRequest } = props;
  const [trigger, setTrigger] = useState<Trigger | null>(null);
  const [activeIndex, setActiveIndex] = useState(0);
  const dismissed = useRef<Trigger | null>(null);
  const commands =
    trigger === null
      ? []
      : filterSlashCommands(trigger.query, {
          inTable: isInTable(editor.state),
          inColumn: columnAround(editor.state.selection.$from) !== null,
          canUpload: filesOf(editor)?.canUpload ?? false,
          canCreatePage,
        });
  const isOpen = commands.length > 0;
  const active = commands[activeIndex] ?? commands[0];

  const close = (): void => {
    dismissed.current = currentTrigger(editor);
    setTrigger(null);
  };
  const run = (id: SlashCommandId): void => {
    setTrigger(null);
    runSlashCommand(editor, id, onRequest);
  };

  useEffect(() => {
    const sync = (): void => {
      const next = currentTrigger(editor);
      if (next !== null && sameTrigger(next, dismissed.current)) return;
      dismissed.current = null;
      setTrigger((previous) => (sameTrigger(previous, next) ? previous : next));
    };
    editor.on('transaction', sync);
    editor.on('update', sync);
    return () => {
      editor.off('transaction', sync);
      editor.off('update', sync);
    };
  }, [editor]);

  const query = trigger?.query;
  useEffect(() => setActiveIndex(0), [query]);

  const onKey = useRef<(event: KeyboardEvent) => void>(() => undefined);
  onKey.current = (event) => {
    if (!isOpen || active === undefined || event.isComposing) return;
    const index = commands.indexOf(active);
    switch (event.key) {
      case 'Escape':
        close();
        break;
      case 'ArrowDown':
        setActiveIndex((index + 1) % commands.length);
        break;
      case 'ArrowUp':
        setActiveIndex((index - 1 + commands.length) % commands.length);
        break;
      case 'Enter':
      case 'Tab':
        run(active.id);
        break;
      default:
        return;
    }
    event.preventDefault();
    event.stopPropagation();
  };
  useEffect(() => {
    const { dom } = editor.view;
    const listener = (event: KeyboardEvent): void => onKey.current(event);
    dom.addEventListener('keydown', listener, { capture: true });
    return () => dom.removeEventListener('keydown', listener, { capture: true });
  }, [editor]);

  const activeId = isOpen && active !== undefined ? itemId(active.id) : null;
  useEffect(() => {
    if (activeId === null) return;
    const { dom } = editor.view;
    dom.setAttribute('aria-activedescendant', activeId);
    document.getElementById(activeId)?.scrollIntoView({ block: 'nearest' });
    return () => dom.removeAttribute('aria-activedescendant');
  }, [editor, activeId]);

  const { ref, style } = useFloating<HTMLDivElement>({
    anchor: () => {
      const { from } = editor.state.selection;
      return trigger === null || trigger.from > from ? null : textBox(editor, trigger.from, from);
    },
    prefer: 'below',
  });
  if (!isOpen) return null;
  const inGroup = (group: SlashCommand['group']): readonly SlashCommand[] =>
    commands.filter((command) => command.group === group);
  return (
    <div
      ref={ref}
      className="nn-menu nn-floating"
      style={style}
      data-testid="slash-menu"
      role="menu"
      aria-label="Insert block"
    >
      {SLASH_GROUPS.filter((group) => inGroup(group).length > 0).map((group) => (
        <div key={group} role="group" aria-label={group}>
          <div className="nn-menu-title" aria-hidden="true">
            {group}
          </div>
          {inGroup(group).map((command) => (
            <button
              key={command.id}
              id={itemId(command.id)}
              type="button"
              role="menuitem"
              tabIndex={-1}
              data-command={command.id}
              data-highlighted={command === active ? 'true' : 'false'}
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => run(command.id)}
            >
              <Icon name={command.id} />
              <span className="nn-menu-label">{command.label}</span>
            </button>
          ))}
        </div>
      ))}
    </div>
  );
}
