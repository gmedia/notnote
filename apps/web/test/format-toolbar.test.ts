import { createElement as h } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { FormatToolbar, TOOLBAR_ACTIONS } from '../src/index.js';
import type { ToolbarActionId } from '../src/index.js';

const EXPECTED_ACTIONS: ReadonlyArray<{
  id: ToolbarActionId;
  label: string;
  activeName: string;
}> = [
  { id: 'bold', label: 'Bold', activeName: 'bold' },
  { id: 'italic', label: 'Italic', activeName: 'italic' },
  { id: 'strike', label: 'Strikethrough', activeName: 'strike' },
  { id: 'code', label: 'Code', activeName: 'code' },
  { id: 'paragraph', label: 'Paragraph', activeName: 'paragraph' },
  { id: 'heading1', label: 'Heading 1', activeName: 'heading' },
  { id: 'heading2', label: 'Heading 2', activeName: 'heading' },
  { id: 'bulletList', label: 'Bullet list', activeName: 'bulletList' },
  { id: 'orderedList', label: 'Ordered list', activeName: 'orderedList' },
  { id: 'blockquote', label: 'Blockquote', activeName: 'blockquote' },
  { id: 'codeBlock', label: 'Code block', activeName: 'codeBlock' },
];

function buttonTags(html: string): string[] {
  return html
    .split('<button')
    .slice(1)
    .map((part) => {
      const end = part.indexOf('>');
      return '<button' + (end === -1 ? part : part.slice(0, end + 1));
    });
}

function tagForId(html: string, id: ToolbarActionId): string {
  const tag = buttonTags(html).find((t) => t.includes(`data-testid="format-btn-${id}"`));
  if (tag === undefined) throw new Error(`Missing toolbar button tag for ${id}`);
  return tag;
}

function countOccurrences(haystack: string, needle: string): number {
  return haystack.split(needle).length - 1;
}

const noop = (): void => {};

describe('TOOLBAR_ACTIONS', () => {
  it('defines the 11 StarterKit actions in exact fixed order with unique non-empty ids and labels', () => {
    expect(TOOLBAR_ACTIONS).toHaveLength(11);
    expect(TOOLBAR_ACTIONS).toEqual(EXPECTED_ACTIONS);

    const ids = TOOLBAR_ACTIONS.map((meta) => meta.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids).toEqual(EXPECTED_ACTIONS.map((meta) => meta.id));

    const labels = TOOLBAR_ACTIONS.map((meta) => meta.label);
    expect(labels.every((label) => label.trim().length > 0)).toBe(true);
    expect(new Set(labels).size).toBe(labels.length);

    for (const meta of TOOLBAR_ACTIONS) {
      expect(meta.activeName.trim().length).toBeGreaterThan(0);
    }

    const byId = new Map(TOOLBAR_ACTIONS.map((meta) => [meta.id, meta.label]));
    expect(byId.get('bold')).toBe('Bold');
    expect(byId.get('italic')).toBe('Italic');
    expect(byId.get('heading1')).toBe('Heading 1');
    expect(byId.get('bulletList')).toBe('Bullet list');
    expect(byId.get('code')).toBe('Code');
    expect(byId.get('codeBlock')).toBe('Code block');
  });
});

describe('FormatToolbar', () => {
  it('renders accessible toolbar markup with Bold alone pressed when enabled', () => {
    const html = renderToStaticMarkup(
      h(FormatToolbar, {
        disabled: false,
        isActionActive: (id: ToolbarActionId) => id === 'bold',
        onRunAction: noop,
      }),
    );

    expect(html).toContain('data-testid="format-toolbar"');
    expect(html).toContain('role="toolbar"');
    expect(html).toContain('aria-label="Text formatting"');
    expect(html).not.toContain('data-testid="content-editor"');

    const tags = buttonTags(html);
    expect(tags).toHaveLength(11);
    for (const meta of EXPECTED_ACTIONS) {
      expect(html).toContain(`data-testid="format-btn-${meta.id}"`);
      expect(html).toContain(`>${meta.label}</button>`);
      expect(tagForId(html, meta.id)).toContain('type="button"');
      expect(tagForId(html, meta.id)).toContain(`aria-label="${meta.label}"`);
      expect(tagForId(html, meta.id)).not.toContain('disabled');
    }

    expect(countOccurrences(html, 'aria-pressed=')).toBe(11);
    expect(countOccurrences(html, 'aria-pressed="true"')).toBe(1);
    expect(countOccurrences(html, 'aria-pressed="false"')).toBe(10);
    const boldTag = tagForId(html, 'bold');
    expect(boldTag).toContain('aria-pressed="true"');
    expect(boldTag).toContain('aria-label="Bold"');
    for (const meta of EXPECTED_ACTIONS) {
      if (meta.id !== 'bold') {
        expect(tagForId(html, meta.id)).toContain('aria-pressed="false"');
      }
    }
  });

  it('renders disabled on every button when disabled is true', () => {
    const html = renderToStaticMarkup(
      h(FormatToolbar, {
        disabled: true,
        isActionActive: () => false,
        onRunAction: noop,
      }),
    );

    expect(html).toContain('data-testid="format-toolbar"');
    const tags = buttonTags(html);
    expect(tags).toHaveLength(11);
    for (const tag of tags) {
      expect(tag).toContain('disabled');
    }
    expect(countOccurrences(html, 'disabled=""')).toBe(11);
    expect(countOccurrences(html, 'aria-pressed="true"')).toBe(0);
    expect(countOccurrences(html, 'aria-pressed="false"')).toBe(11);
  });

  it('reflects every active id from isActionActive independently', () => {
    const activeIds: readonly ToolbarActionId[] = ['italic', 'bulletList'];
    const html = renderToStaticMarkup(
      h(FormatToolbar, {
        disabled: false,
        isActionActive: (id: ToolbarActionId) => activeIds.includes(id),
        onRunAction: noop,
      }),
    );

    expect(countOccurrences(html, 'aria-pressed="true"')).toBe(2);
    expect(countOccurrences(html, 'aria-pressed="false"')).toBe(9);
    expect(tagForId(html, 'italic')).toContain('aria-pressed="true"');
    expect(tagForId(html, 'bulletList')).toContain('aria-pressed="true"');
    expect(tagForId(html, 'bold')).toContain('aria-pressed="false"');
  });
});
