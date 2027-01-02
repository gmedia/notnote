import { describe, expect, it, vi } from 'vitest';
import {
  MAX_MARKDOWN_FILE_BYTES,
  MAX_MARKDOWN_FILES,
  planMarkdownImport,
  planMarkdownImportAsync,
} from '../src/import/markdown-files.js';
import type {
  MarkdownImportInput,
  MarkdownImportPlannedFile,
} from '../src/import/markdown-files.js';

vi.mock('@notnote/editor', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@notnote/editor')>();
  return {
    ...actual,
    markdownToDocument: (markdown: string) => {
      if (markdown.includes('CONVERSION_FAILS')) throw new Error('parser exploded');
      return actual.markdownToDocument(markdown);
    },
  };
});

const encoder = new TextEncoder();

function file(name: string, text: string): MarkdownImportInput {
  const bytes = encoder.encode(text);
  return { name, size: bytes.byteLength, bytes };
}

function ready(entry: MarkdownImportPlannedFile | undefined) {
  if (entry === undefined || !entry.ok) throw new Error('Expected a ready file');
  return entry.file;
}

function refused(entry: MarkdownImportPlannedFile | undefined) {
  if (entry === undefined || entry.ok) throw new Error('Expected a refused file');
  return entry;
}

describe('planMarkdownImport titles and content', () => {
  it('uses the file name without .md when there is no heading', () => {
    const plan = planMarkdownImport([file('My Notes.MD', 'Plain body text.\n')]);
    expect(plan.batchError).toBeNull();
    const planned = ready(plan.files[0]);
    expect(planned.title).toBe('My Notes');
    expect(planned.document.content).toHaveLength(1);
    expect(planned.document.content[0]?.type).toBe('paragraph');
    expect(planned.unsupported).toEqual([]);
  });

  it('uses the first plain heading as the title and removes it from the body', () => {
    const plan = planMarkdownImport([
      file('ignored-name.md', '# The real title\n\nFirst **bold** paragraph.\n'),
    ]);
    const planned = ready(plan.files[0]);
    expect(planned.title).toBe('The real title');
    expect(planned.document.content).toHaveLength(1);
    expect(planned.document.content[0]?.type).toBe('paragraph');
  });

  it('uses a level two heading too, and keeps a heading with marks in the body', () => {
    const plan = planMarkdownImport([
      file('a.md', '## Section\n\nBody'),
      file('b.md', '# **Bold heading**\n\nBody'),
    ]);
    expect(ready(plan.files[0]).title).toBe('Section');
    const marked = ready(plan.files[1]);
    expect(marked.title).toBe('b');
    expect(marked.document.content[0]?.type).toBe('heading');
  });

  it('falls back to Untitled and limits the title length', () => {
    const plan = planMarkdownImport([
      file('.md', 'body'),
      file(`${'x'.repeat(600)}.md`, 'body'),
      file('empty-heading.md', '#   \n\nbody'),
    ]);
    expect(ready(plan.files[0]).title).toBe('Untitled');
    expect(ready(plan.files[1]).title).toHaveLength(500);
    expect(ready(plan.files[2]).title).toBe('empty-heading');
  });

  it('keeps a heading that cannot be used in full in the body and uses the file name', () => {
    const longHeading = 'h'.repeat(501);
    const plan = planMarkdownImport([
      file('long-heading.md', `# ${longHeading}\n\nBody\n`),
      file('limit-heading.md', `# ${'h'.repeat(500)}\n\nBody\n`),
    ]);
    const long = ready(plan.files[0]);
    expect(long.title).toBe('long-heading');
    expect(long.document.content[0]?.type).toBe('heading');
    expect(long.document.content[0]?.content?.[0]?.text).toBe(longHeading);
    expect(long.document.content[1]?.type).toBe('paragraph');
    expect(long.unsupported).toEqual([]);
    const limit = ready(plan.files[1]);
    expect(limit.title).toBe('h'.repeat(500));
    expect(limit.document.content).toHaveLength(1);
  });

  it('strips a UTF-8 BOM and reads Markdown through the editor schema', () => {
    const bytes = new Uint8Array([0xef, 0xbb, 0xbf, ...encoder.encode('# BOM title\n\nText')]);
    const plan = planMarkdownImport([{ name: 'bom.md', size: bytes.byteLength, bytes }]);
    const planned = ready(plan.files[0]);
    expect(planned.title).toBe('BOM title');
    expect(planned.document.content[0]?.type).toBe('paragraph');
  });

  it('lists what the editor cannot keep', () => {
    const plan = planMarkdownImport([
      file('loss.md', '# Losses\n\nA **`b`** c\n\n[bad](javascript:alert(1))\n'),
    ]);
    const planned = ready(plan.files[0]);
    expect(planned.title).toBe('Losses');
    expect(planned.unsupported).toEqual([
      { kind: 'bold', count: 1 },
      { kind: 'link', count: 1 },
    ]);
  });

  it('reads an equation as its own block, and loses nothing', () => {
    const plan = planMarkdownImport([
      file('math.md', '# Math\n\n$$x^2$$\n\n$$\n\\frac{a}{b}\n+ c\n$$\n\nEnd\n'),
    ]);
    const planned = ready(plan.files[0]);
    expect(planned.document.content.map(({ type, attrs }) => ({ type, attrs }))).toEqual([
      { type: 'equation', attrs: { expression: 'x^2' } },
      { type: 'equation', attrs: { expression: '\\frac{a}{b}\n+ c' } },
      { type: 'paragraph', attrs: undefined },
    ]);
    expect(planned.unsupported).toEqual([]);
  });

  it('reports a dropped unsafe link even when its label is the same address', () => {
    const plan = planMarkdownImport([
      file(
        'same.md',
        '[javascript:alert(1)](javascript:alert(1))\n\n[javascript:alert(1)](javascript:alert(1))\n',
      ),
    ]);
    expect(ready(plan.files[0]).unsupported).toEqual([{ kind: 'link', count: 2 }]);
  });

  it('reports a dropped unsafe link after a link that wraps an image', () => {
    const plan = planMarkdownImport([
      file('nested.md', '[![alt](https://safe)](https://safe) [bad](javascript:alert(1))\n'),
    ]);
    expect(ready(plan.files[0]).unsupported).toEqual([{ kind: 'link', count: 1 }]);
  });

  it('reports a file whose conversion throws and keeps the other files', async () => {
    const files = [file('bad.md', 'CONVERSION_FAILS'), file('good.md', '# Good\n\nBody')];
    const plan = planMarkdownImport(files);
    expect(plan.batchError).toBeNull();
    const bad = refused(plan.files[0]);
    expect(bad.reason).toBe('conversion_failed');
    expect(bad.message).toContain('bad.md');
    expect(bad.message).toContain('parser exploded');
    expect(ready(plan.files[1]).title).toBe('Good');

    const asyncPlan = await planMarkdownImportAsync(files);
    expect(asyncPlan.batchError).toBeNull();
    expect(asyncPlan.files[0]?.ok).toBe(false);
    expect(ready(asyncPlan.files[1]).title).toBe('Good');
  });

  it('ignores link syntax in code blocks, inline code, escapes and HTML tags', () => {
    const plan = planMarkdownImport([
      file(
        'ignored.md',
        [
          '```md',
          '[a](javascript:alert(1))',
          '- ```',
          '```',
          '',
          '`[b](javascript:alert(2))`',
          '',
          '\\[c](javascript:alert(3))',
          '',
          '<a href="[d](javascript:alert(4))">tag</a>',
          '',
        ].join('\n'),
      ),
    ]);
    expect(ready(plan.files[0]).unsupported).toEqual([]);
  });

  it('reports dropped unsafe autolinks and handles a large run of link brackets', () => {
    const autolink = planMarkdownImport([file('auto.md', '<javascript:alert(1)>')]);
    expect(ready(autolink.files[0]).unsupported).toEqual([{ kind: 'link', count: 1 }]);

    const started = Date.now();
    const big = planMarkdownImport([file('many.md', ']('.repeat(MAX_MARKDOWN_FILE_BYTES / 2))]);
    expect(ready(big.files[0]).unsupported).toEqual([]);
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  it('handles a huge unclosed fence followed by blank lines without rebuilding the fence', () => {
    const fence = '`'.repeat(MAX_MARKDOWN_FILE_BYTES / 2);
    const text = `${fence}\n${'\n'.repeat(5_000)}`;
    const started = Date.now();
    const plan = planMarkdownImport([file('fence.md', text)]);
    expect(ready(plan.files[0]).unsupported).toEqual([]);
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  it('stops async planning when cancelled and yields between files', async () => {
    const controller = new AbortController();
    let yields = 0;
    const plan = await planMarkdownImportAsync(
      [file('one.md', 'Body one'), file('two.md', 'Body two')],
      {},
      {
        signal: controller.signal,
        yieldControl: async () => {
          yields += 1;
          if (yields === 1) controller.abort();
        },
      },
    );
    expect(yields).toBe(1);
    expect(plan.cancelled).toBe(true);
    expect(plan.batchError).toBeNull();
    expect(plan.files).toEqual([]);
  });

  it('does not parse files when async planning starts already cancelled', async () => {
    const controller = new AbortController();
    controller.abort();
    const plan = await planMarkdownImportAsync(
      [file('one.md', '# One\n\nBody')],
      {},
      {
        signal: controller.signal,
        yieldControl: async () => {
          throw new Error('Should not yield after cancellation');
        },
      },
    );
    expect(plan.cancelled).toBe(true);
    expect(plan.files).toEqual([]);
  });
});

describe('planMarkdownImport limits and refusals', () => {
  it('refuses more than 50 files as a batch before reading anything', () => {
    const files = Array.from({ length: MAX_MARKDOWN_FILES + 1 }, (_, index) => ({
      name: `${index}.md`,
      size: 1,
    }));
    const plan = planMarkdownImport(files);
    expect(plan.batchError).toContain('50');
    expect(plan.batchError).toContain('51');
    expect(plan.files).toHaveLength(files.length);
    expect(plan.files.map((entry) => entry.name)).toEqual(files.map((file) => file.name));
    expect(plan.files.every((entry) => !entry.ok)).toBe(true);
    const first = refused(plan.files[0]);
    expect(first.reason).toBe('too_many');
    expect(first.message).toContain('0.md');
    expect(first.message).toContain('50');
    expect(planMarkdownImport(files.slice(0, MAX_MARKDOWN_FILES)).batchError).toBeNull();
  });

  it('refuses a file over the 1 MB limit and accepts the exact limit', () => {
    const over = planMarkdownImport([{ name: 'big.md', size: MAX_MARKDOWN_FILE_BYTES + 1 }]);
    const refusedEntry = refused(over.files[0]);
    expect(refusedEntry.reason).toBe('too_large');
    expect(refusedEntry.message).toContain('big.md');
    expect(refusedEntry.message).toContain('1 MB');

    const bytes = encoder.encode('a');
    const exact = planMarkdownImport([{ name: 'ok.md', size: bytes.byteLength, bytes }], {
      maxBytes: 1,
    });
    expect(exact.files[0]?.ok).toBe(true);
    const smaller = planMarkdownImport([{ name: 'too-big.md', size: bytes.byteLength, bytes }], {
      maxBytes: 0,
    });
    expect(refused(smaller.files[0]).reason).toBe('too_large');
  });

  it('refuses files that are not UTF-8 text, not Markdown, or unreadable', () => {
    const invalid = new Uint8Array([0xff, 0xfe]);
    const withNul = encoder.encode('text\u0000more');
    const plan = planMarkdownImport([
      { name: 'binary.md', size: invalid.byteLength, bytes: invalid },
      { name: 'nul.md', size: withNul.byteLength, bytes: withNul },
      file('notes.txt', 'text'),
      { name: 'unreadable.md', size: 10 },
    ]);
    expect(refused(plan.files[0]).reason).toBe('not_utf8');
    expect(refused(plan.files[0]).message).toContain('not UTF-8 text');
    expect(refused(plan.files[1]).reason).toBe('not_utf8');
    expect(refused(plan.files[2]).reason).toBe('not_markdown');
    expect(refused(plan.files[3]).reason).toBe('unreadable');
  });

  it('keeps refused files in order and lets the others through', () => {
    const plan = planMarkdownImport([
      file('good.md', '# Good\n\nBody'),
      { name: 'large.md', size: MAX_MARKDOWN_FILE_BYTES + 1 },
      file('also-good.md', 'Second'),
    ]);
    expect(plan.batchError).toBeNull();
    expect(plan.files.map((entry) => entry.ok)).toEqual([true, false, true]);
    expect(ready(plan.files[2]).title).toBe('also-good');
  });
});
