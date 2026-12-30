import type { BlockKind } from './editor/block-kinds.js';

/** What the slash menu can insert, or turn the current block into. */
export type SlashCommandId = BlockKind | 'horizontalRule' | 'image' | 'file' | 'table';

export const SLASH_GROUPS = ['Text', 'Lists', 'Containers', 'Media'] as const;
export type SlashGroup = (typeof SLASH_GROUPS)[number];

export type SlashCommand = {
  readonly id: SlashCommandId;
  readonly label: string;
  readonly keywords: readonly string[];
  readonly group: SlashGroup;
};

export type SlashTrigger = {
  readonly active: boolean;
  readonly query: string;
  readonly triggerLength: number;
};

/** The commands of a group are next to each other. */
export const SLASH_COMMANDS: readonly SlashCommand[] = [
  { id: 'paragraph', label: 'Paragraph', keywords: ['p', 'text'], group: 'Text' },
  { id: 'heading1', label: 'Heading 1', keywords: ['h1', 'title'], group: 'Text' },
  { id: 'heading2', label: 'Heading 2', keywords: ['h2'], group: 'Text' },
  { id: 'heading3', label: 'Heading 3', keywords: ['h3'], group: 'Text' },
  { id: 'blockquote', label: 'Quote', keywords: ['quote', 'blockquote'], group: 'Text' },
  { id: 'codeBlock', label: 'Code block', keywords: ['code', 'pre'], group: 'Text' },
  { id: 'horizontalRule', label: 'Divider', keywords: ['hr', 'divider', 'line'], group: 'Text' },
  { id: 'bulletList', label: 'Bullet list', keywords: ['ul', 'list'], group: 'Lists' },
  { id: 'orderedList', label: 'Ordered list', keywords: ['ol', 'numbered'], group: 'Lists' },
  { id: 'taskList', label: 'Task list', keywords: ['todo', 'to-do', 'checkbox'], group: 'Lists' },
  { id: 'toggle', label: 'Toggle', keywords: ['collapse', 'details'], group: 'Containers' },
  { id: 'callout', label: 'Callout', keywords: ['note', 'info', 'emoji'], group: 'Containers' },
  { id: 'image', label: 'Image', keywords: ['picture', 'photo'], group: 'Media' },
  { id: 'file', label: 'File', keywords: ['upload', 'attachment', 'pdf'], group: 'Media' },
  { id: 'table', label: 'Table', keywords: ['grid', 'rows'], group: 'Media' },
];

/**
 * A table cannot be in a table, so it is not offered there. A file has to be uploaded, which not
 * every server can store.
 */
export function filterSlashCommands(
  query: string,
  inTable = false,
  canUpload = true,
): readonly SlashCommand[] {
  const q = query.trim().toLowerCase();
  return SLASH_COMMANDS.filter(
    (item) =>
      (item.label.toLowerCase().includes(q) || item.keywords.some((k) => k.includes(q))) &&
      !(inTable && item.id === 'table') &&
      (canUpload || item.id !== 'file'),
  );
}

function inactiveTrigger(): SlashTrigger {
  return { active: false, query: '', triggerLength: 0 };
}

export function parseSlashTrigger(textBeforeCursor: string): SlashTrigger {
  const idx = Math.max(
    textBeforeCursor.lastIndexOf(' '),
    textBeforeCursor.lastIndexOf('\n'),
    textBeforeCursor.lastIndexOf('\t'),
  );
  const token = idx === -1 ? textBeforeCursor : textBeforeCursor.slice(idx + 1);
  if (!token.startsWith('/') || token.length < 1 || token.length > 32) {
    return inactiveTrigger();
  }
  const query = token.slice(1);
  const noWhitespace = query
    .split('')
    .every((ch) => ch !== ' ' && ch !== '\n' && ch !== '\t' && ch !== '\r');
  if (!noWhitespace) return inactiveTrigger();
  return { active: true, query, triggerLength: token.length };
}
