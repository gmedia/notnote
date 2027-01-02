import { describe, expect, it } from 'vitest';
import {
  SLASH_COMMANDS,
  SLASH_GROUPS,
  filterSlashCommands,
  parseSlashTrigger,
} from '../src/slash-menu.js';
import type { SlashCommandId } from '../src/slash-menu.js';

const EXPECTED_ORDER: ReadonlyArray<{ id: SlashCommandId; label: string }> = [
  { id: 'paragraph', label: 'Paragraph' },
  { id: 'heading1', label: 'Heading 1' },
  { id: 'heading2', label: 'Heading 2' },
  { id: 'heading3', label: 'Heading 3' },
  { id: 'blockquote', label: 'Quote' },
  { id: 'codeBlock', label: 'Code block' },
  { id: 'horizontalRule', label: 'Divider' },
  { id: 'bulletList', label: 'Bullet list' },
  { id: 'orderedList', label: 'Ordered list' },
  { id: 'taskList', label: 'Task list' },
  { id: 'toggle', label: 'Toggle' },
  { id: 'callout', label: 'Callout' },
  { id: 'columns2', label: '2 columns' },
  { id: 'columns3', label: '3 columns' },
  { id: 'childPage', label: 'Page' },
  { id: 'image', label: 'Image' },
  { id: 'video', label: 'Video' },
  { id: 'audio', label: 'Audio' },
  { id: 'pdf', label: 'PDF' },
  { id: 'file', label: 'File' },
  { id: 'bookmark', label: 'Bookmark' },
  { id: 'table', label: 'Table' },
  { id: 'equation', label: 'Equation' },
  { id: 'tableOfContents', label: 'Table of contents' },
  { id: 'breadcrumb', label: 'Breadcrumb' },
];

const labelsOf = (items: ReadonlyArray<{ label: string }>): string[] =>
  items.map((item) => item.label);

describe('SLASH_COMMANDS and filterSlashCommands', () => {
  it('defines the 25 commands in exact id and label order', () => {
    expect(SLASH_COMMANDS).toHaveLength(25);
    expect(SLASH_COMMANDS.map((c) => ({ id: c.id, label: c.label }))).toEqual(EXPECTED_ORDER);
    for (const item of SLASH_COMMANDS) {
      expect(item.keywords.length).toBeGreaterThan(0);
      for (const keyword of item.keywords) expect(keyword).toBe(keyword.toLowerCase());
    }
  });

  it('returns all 25 commands in order as a fresh array for an empty query', () => {
    const all = filterSlashCommands('');
    expect(all).not.toBe(SLASH_COMMANDS);
    expect(labelsOf(all)).toEqual(EXPECTED_ORDER.map((c) => c.label));
    expect(labelsOf(filterSlashCommands('   '))).toEqual(labelsOf(SLASH_COMMANDS));
  });

  it('keeps the commands of a group next to each other', () => {
    const groups = SLASH_COMMANDS.map((command) => command.group);
    const starts = groups.filter((group, index) => group !== groups[index - 1]);
    expect(starts).toEqual([...SLASH_GROUPS]);
  });

  it('offers no block that cannot be edited yet', () => {
    const ids = SLASH_COMMANDS.map(({ id }) => String(id));
    for (const planned of ['mention', 'syncedBlock']) expect(ids).not.toContain(planned);
  });

  it('offers no table in a table', () => {
    const ids = (inTable: boolean) => filterSlashCommands('tab', { inTable }).map(({ id }) => id);
    expect(ids(false)).toEqual(['table', 'tableOfContents']);
    expect(ids(true)).toEqual(['tableOfContents']);
  });

  it('offers columns where they have room', () => {
    expect(filterSlashCommands('colu').map(({ id }) => id)).toEqual(['columns2', 'columns3']);
    expect(filterSlashCommands('3col').map(({ id }) => id)).toEqual(['columns3']);
    expect(filterSlashCommands('colu', { inTable: true })).toEqual([]);
    expect(filterSlashCommands('colu', { inColumn: true })).toEqual([]);
    expect(filterSlashCommands('grid', { inColumn: true }).map(({ id }) => id)).toEqual(['table']);
  });

  it('offers a page only where one can be created', () => {
    expect(filterSlashCommands('page').map(({ id }) => id)).toEqual(['childPage']);
    expect(filterSlashCommands('page', { canCreatePage: false })).toEqual([]);
  });

  it('offers a breadcrumb only where the pages are known', () => {
    expect(filterSlashCommands('bread').map(({ id }) => id)).toEqual(['breadcrumb']);
    expect(filterSlashCommands('bread', { canCreatePage: false })).toEqual([]);
  });

  it.each([
    ['toc', 'tableOfContents'],
    ['path', 'breadcrumb'],
    ['math', 'equation'],
    ['latex', 'equation'],
    ['mp4', 'video'],
    ['music', 'audio'],
    ['pdf', 'pdf'],
  ])('finds the block for "%s" first', (query, id) => {
    expect(filterSlashCommands(query)[0]?.id).toBe(id);
  });

  it('offers files only where they can be uploaded', () => {
    expect(filterSlashCommands('upload').map(({ id }) => id)).toEqual(['file']);
    expect(filterSlashCommands('upload', { canUpload: false })).toEqual([]);
    expect(filterSlashCommands('', { canUpload: false })).toHaveLength(24);
  });

  it('matches headings for hea and code block for cod', () => {
    expect(labelsOf(filterSlashCommands('hea'))).toEqual(['Heading 1', 'Heading 2', 'Heading 3']);
    expect(filterSlashCommands('cod').map((c) => c.id)).toEqual(['codeBlock']);
  });

  it('matches case-insensitively via lowercase keywords (UL -> Bullet list)', () => {
    const result = filterSlashCommands('UL');
    // `formula` has these letters too, but comes later.
    expect(labelsOf(result)).toEqual(['Bullet list', 'Equation']);
    expect(result[0]?.id).toBe('bulletList');
    expect(result[0]?.keywords).toContain('ul');
    expect(labelsOf(filterSlashCommands('HR'))).toEqual(['Divider']);
    expect(labelsOf(filterSlashCommands('text'))).toEqual(['Paragraph']);
  });

  it('treats regex-looking and non-matching queries literally without throwing', () => {
    expect(filterSlashCommands('h.+')).toEqual([]);
    expect(filterSlashCommands('h.*')).toEqual([]);
    expect(filterSlashCommands('[')).toEqual([]);
    expect(filterSlashCommands('zzz')).toEqual([]);
  });

  it('trims surrounding whitespace and never mutates SLASH_COMMANDS', () => {
    const snapshot = JSON.stringify(SLASH_COMMANDS);
    expect(labelsOf(filterSlashCommands('  hea  '))).toEqual([
      'Heading 1',
      'Heading 2',
      'Heading 3',
    ]);
    filterSlashCommands('paragraph');
    expect(JSON.stringify(SLASH_COMMANDS)).toBe(snapshot);
  });
});

describe('parseSlashTrigger', () => {
  it('activates on a bare slash at start or after whitespace', () => {
    expect(parseSlashTrigger('/')).toEqual({ active: true, query: '', triggerLength: 1 });
    expect(parseSlashTrigger('hello /')).toEqual({
      active: true,
      query: '',
      triggerLength: 1,
    });
  });

  it('extracts query and triggerLength for slash tokens after text, newlines, and tabs', () => {
    expect(parseSlashTrigger('/hea')).toEqual({
      active: true,
      query: 'hea',
      triggerLength: 4,
    });
    expect(parseSlashTrigger('hello /code')).toEqual({
      active: true,
      query: 'code',
      triggerLength: 5,
    });
    expect(parseSlashTrigger('line1\n/quote')).toEqual({
      active: true,
      query: 'quote',
      triggerLength: 6,
    });
    expect(parseSlashTrigger('col\t/h2')).toEqual({
      active: true,
      query: 'h2',
      triggerLength: 3,
    });
  });

  it('stays inactive without a token-leading slash', () => {
    const inactive = { active: false, query: '', triggerLength: 0 };
    expect(parseSlashTrigger('plain text')).toEqual(inactive);
    expect(parseSlashTrigger('')).toEqual(inactive);
    expect(parseSlashTrigger('a/b')).toEqual(inactive);
    expect(parseSlashTrigger('a /b ')).toEqual(inactive);
    expect(parseSlashTrigger('/a b')).toEqual(inactive);
    expect(parseSlashTrigger('/a\tb')).toEqual(inactive);
    expect(parseSlashTrigger('/a\rb')).toEqual(inactive);
  });

  it('enforces the 32-character total token boundary', () => {
    const atLimit = `/${'a'.repeat(31)}`;
    const overLimit = `/${'a'.repeat(32)}`;
    expect(atLimit).toHaveLength(32);
    expect(overLimit).toHaveLength(33);
    expect(parseSlashTrigger(`text ${atLimit}`)).toEqual({
      active: true,
      query: 'a'.repeat(31),
      triggerLength: 32,
    });
    expect(parseSlashTrigger(overLimit)).toEqual({
      active: false,
      query: '',
      triggerLength: 0,
    });
  });
});
