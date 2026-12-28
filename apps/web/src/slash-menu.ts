export type SlashCommandId =
  | 'paragraph'
  | 'heading1'
  | 'heading2'
  | 'heading3'
  | 'bulletList'
  | 'orderedList'
  | 'blockquote'
  | 'codeBlock'
  | 'horizontalRule';

export type SlashCommand = {
  readonly id: SlashCommandId;
  readonly label: string;
  readonly keywords: readonly string[];
};

export type SlashTrigger = {
  readonly active: boolean;
  readonly query: string;
  readonly triggerLength: number;
};

export const SLASH_COMMANDS: readonly SlashCommand[] = [
  { id: 'paragraph', label: 'Paragraph', keywords: ['p', 'text'] },
  { id: 'heading1', label: 'Heading 1', keywords: ['h1', 'title'] },
  { id: 'heading2', label: 'Heading 2', keywords: ['h2'] },
  { id: 'heading3', label: 'Heading 3', keywords: ['h3'] },
  { id: 'bulletList', label: 'Bullet list', keywords: ['ul', 'list'] },
  { id: 'orderedList', label: 'Ordered list', keywords: ['ol', 'numbered'] },
  { id: 'blockquote', label: 'Quote', keywords: ['quote', 'blockquote'] },
  { id: 'codeBlock', label: 'Code block', keywords: ['code', 'pre'] },
  { id: 'horizontalRule', label: 'Divider', keywords: ['hr', 'divider', 'line'] },
];

export function filterSlashCommands(query: string): readonly SlashCommand[] {
  const q = query.trim().toLowerCase();
  return SLASH_COMMANDS.filter(
    (item) => item.label.toLowerCase().includes(q) || item.keywords.some((k) => k.includes(q)),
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
