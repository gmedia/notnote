import { describe, expect, it } from 'vitest';
import { WEB_APP_NAME, WEB_ROUTES } from '../src/index';

describe('web app contract', () => {
  it('names the app', () => {
    expect(WEB_APP_NAME).toContain('NotNote');
  });

  it('reserves the page and database routes', () => {
    expect(WEB_ROUTES).toContain('/page/:pageId');
    expect(WEB_ROUTES).toContain('/database/:databaseId');
  });
});

import { richTextToHtml } from '@notnote/editor';
import { notionColorCss } from '@notnote/ui';
import type { RichTextSpan } from '@notnote/shared';

interface SimpleCssRule {
  readonly selector: string;
  readonly body: string;
}

function readSimpleRules(css: string): SimpleCssRule[] {
  return Array.from(css.matchAll(/([^{}]+)\{([^{}]*)\}/g), (match) => ({
    selector: match[1]?.trim() ?? '',
    body: match[2]?.trim() ?? '',
  }));
}

const SUPPORTED_COLORS = [
  'gray',
  'brown',
  'orange',
  'yellow',
  'green',
  'blue',
  'purple',
  'pink',
  'red',
] as const;
const COLOR_NAMES = SUPPORTED_COLORS.flatMap((name) => [name, `${name}_background`]);

describe('rich text color stylesheet', () => {
  it.each(COLOR_NAMES)('styles the attribute richTextToHtml writes for %s', (color) => {
    const span: RichTextSpan = {
      text: 'x',
      annotations: {
        bold: false,
        italic: false,
        strikethrough: false,
        underline: false,
        code: false,
        color,
      },
      link: null,
    };
    const html = richTextToHtml([span]);
    const match = /^<([a-z]+) ([a-z-]+)="([^"]+)">x<\/span>$/.exec(html);
    if (!match) {
      throw new Error(`Unexpected rich text HTML: ${html}`);
    }
    const tag = match[1];
    const attribute = match[2];
    const value = match[3];
    expect(tag).toBe('span');
    expect(value).toBe(color);

    const selector = `[${attribute}='${value}']`;
    const rule = readSimpleRules(notionColorCss()).find(
      (candidate) => candidate.selector === selector,
    );
    const isBackground = color.endsWith('_background');
    const baseName = isBackground ? color.slice(0, -'_background'.length) : color;
    const expectedBody = isBackground
      ? `background-color: var(--nn-${baseName}-background);`
      : `color: var(--nn-${baseName}-text);`;

    expect(rule, selector).toBeDefined();
    expect(rule?.body).toBe(expectedBody);
  });
});
