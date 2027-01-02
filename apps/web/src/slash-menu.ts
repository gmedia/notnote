import type { BlockKind } from './editor/block-kinds.js';
import type { MediaType } from './editor/media.js';

/** What the slash menu can insert, or turn the current block into. */
export type SlashCommandId =
  | BlockKind
  | 'horizontalRule'
  | 'columns2'
  | 'columns3'
  | 'childPage'
  | 'image'
  | MediaType
  | 'file'
  | 'bookmark'
  | 'table'
  | 'equation'
  | 'tableOfContents'
  | 'breadcrumb';

export const SLASH_GROUPS = ['Text', 'Lists', 'Containers', 'Layout', 'Media'] as const;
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
  { id: 'columns2', label: '2 columns', keywords: ['columns', '2col', 'layout'], group: 'Layout' },
  { id: 'columns3', label: '3 columns', keywords: ['columns', '3col', 'layout'], group: 'Layout' },
  { id: 'childPage', label: 'Page', keywords: ['subpage', 'child', 'new'], group: 'Media' },
  { id: 'image', label: 'Image', keywords: ['picture', 'photo'], group: 'Media' },
  { id: 'video', label: 'Video', keywords: ['movie', 'film', 'mp4'], group: 'Media' },
  { id: 'audio', label: 'Audio', keywords: ['sound', 'music', 'mp3'], group: 'Media' },
  { id: 'pdf', label: 'PDF', keywords: ['document', 'embed'], group: 'Media' },
  { id: 'file', label: 'File', keywords: ['upload', 'attachment', 'pdf'], group: 'Media' },
  { id: 'bookmark', label: 'Bookmark', keywords: ['link', 'url', 'web'], group: 'Media' },
  { id: 'table', label: 'Table', keywords: ['grid', 'rows'], group: 'Media' },
  { id: 'equation', label: 'Equation', keywords: ['math', 'formula', 'latex'], group: 'Media' },
  {
    id: 'tableOfContents',
    label: 'Table of contents',
    keywords: ['toc', 'outline', 'index'],
    group: 'Media',
  },
  { id: 'breadcrumb', label: 'Breadcrumb', keywords: ['path', 'parents'], group: 'Media' },
];

/** Where the menu is open, and what the app can do there. */
export interface SlashContext {
  readonly inTable?: boolean;
  readonly inColumn?: boolean;
  readonly canUpload?: boolean;
  /** Whether the editor knows the pages of the app. */
  readonly canCreatePage?: boolean;
}

/**
 * A table cannot be in a table, and columns have no room in a cell or in a column, so they are not
 * offered there. A file has to be uploaded, which not every server can store. A page and a breadcrumb
 * need the pages of the app.
 */
function isOffered(id: SlashCommandId, context: SlashContext): boolean {
  const { inTable = false, inColumn = false, canUpload = true, canCreatePage = true } = context;
  switch (id) {
    case 'table':
      return !inTable;
    case 'columns2':
    case 'columns3':
      return !inTable && !inColumn;
    case 'file':
      return canUpload;
    case 'childPage':
    case 'breadcrumb':
      return canCreatePage;
    default:
      return true;
  }
}

export function filterSlashCommands(
  query: string,
  context: SlashContext = {},
): readonly SlashCommand[] {
  const q = query.trim().toLowerCase();
  return SLASH_COMMANDS.filter(
    ({ id, label, keywords }) =>
      (label.toLowerCase().includes(q) || keywords.some((k) => k.includes(q))) &&
      isOffered(id, context),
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
