import { describe, expect, it } from 'vitest';
import {
  NOTION_BLOCK_MAP,
  isNativeMapping,
  isSafeRichTextHref,
  mapNotionRichText,
  mapSingleRichText,
} from '../src/index';
import type { NotionRichTextAnnotationsInput, NotionRichTextInput } from '../src/index';

function makeAnnotations(): NotionRichTextAnnotationsInput {
  return {
    bold: true,
    italic: false,
    strikethrough: true,
    underline: true,
    code: false,
    color: 'orange_background',
  };
}

function makeItem(overrides: Partial<NotionRichTextInput> = {}): NotionRichTextInput {
  return {
    plainText: 'sample text',
    href: null,
    annotations: makeAnnotations(),
    ...overrides,
  };
}

describe('isSafeRichTextHref', () => {
  it('accepts only http and https URLs without credentials', () => {
    expect(isSafeRichTextHref('https://example.com/docs?a=1')).toBe(true);
    expect(isSafeRichTextHref('http://localhost:8080/x')).toBe(true);
    expect(isSafeRichTextHref('http://127.0.0.1:3000/path')).toBe(true);
    expect(isSafeRichTextHref('https://sub.example.co.id/a/b#hash')).toBe(true);
  });

  it('rejects non-web schemes, credentials, invalid URLs, NUL, and overlong hrefs', () => {
    const unsafe = [
      'javascript:alert(1)',
      'data:text/html,x',
      'mailto:a@b.co',
      'file:///etc/hosts',
      'vbscript:msgbox(1)',
      'ftp://example.com/file',
      'not a url',
      'https://user:pw@example.com/',
      'https://user@example.com/',
      'https://:pw@example.com/',
      'https://',
      '',
      '   ',
      'https://example.com/a\0b',
      `https://example.com/${'a'.repeat(2048)}`,
    ];
    for (const href of unsafe) {
      expect(isSafeRichTextHref(href)).toBe(false);
    }
  });

  it('enforces the 2048 character limit inclusively', () => {
    const prefix = 'https://example.com/';
    const exact = `${prefix}${'a'.repeat(2048 - prefix.length)}`;
    expect(exact.length).toBe(2048);
    expect(isSafeRichTextHref(exact)).toBe(true);
    expect(isSafeRichTextHref(`${exact}a`)).toBe(false);
  });
});

describe('mapSingleRichText and mapNotionRichText', () => {
  it('maps plain text with href null without counting links and preserves exact text and annotations', () => {
    const text = '  Halo dunia \u{1f680} café  \n';
    const item = makeItem({ plainText: text, href: null });
    const single = mapSingleRichText(item);

    expect(single.isLinkCandidate).toBe(false);
    expect(single.linkResolved).toBe(false);
    expect(single.span.text).toBe(text);
    expect(single.span.link).toBeNull();
    expect(single.span.annotations).toEqual({
      bold: true,
      italic: false,
      strikethrough: true,
      underline: true,
      code: false,
      color: 'orange_background',
    });
    expect(Object.keys(single.span.annotations).sort()).toEqual(
      ['bold', 'code', 'color', 'italic', 'strikethrough', 'underline'].sort(),
    );

    const batch = mapNotionRichText([item]);
    expect(batch.spans).toHaveLength(1);
    expect(batch.linksTotal).toBe(0);
    expect(batch.linksResolved).toBe(0);
  });

  it('treats empty and whitespace-only href as non-candidates', () => {
    const result = mapNotionRichText([
      makeItem({ plainText: 'empty', href: '' }),
      makeItem({ plainText: 'spaces', href: ' \t ' }),
    ]);
    expect(result.linksTotal).toBe(0);
    expect(result.linksResolved).toBe(0);
    for (const span of result.spans) {
      expect(span.link).toBeNull();
    }
  });

  it('keeps safe http and https links verbatim and counts them resolved', () => {
    const hrefs = ['https://example.com/docs?a=1', 'http://localhost:8080/x'];
    const result = mapNotionRichText(hrefs.map((href) => makeItem({ href })));

    expect(result.linksTotal).toBe(2);
    expect(result.linksResolved).toBe(2);
    expect(result.spans.map((span) => span.link)).toEqual(hrefs);

    for (const href of hrefs) {
      const single = mapSingleRichText(makeItem({ href }));
      expect(single.isLinkCandidate).toBe(true);
      expect(single.linkResolved).toBe(true);
      expect(single.span.link).toBe(href);
    }
  });

  it('preserves original href string without URL normalization', () => {
    const href = 'HTTPS://Example.COM:443/a/../b?q=1';
    expect(isSafeRichTextHref(href)).toBe(true);
    const single = mapSingleRichText(makeItem({ href }));
    expect(single.span.link).toBe(href);
    expect(single.linkResolved).toBe(true);
  });

  it('strips unsafe links to null while preserving text and counting unresolved candidates', () => {
    const unsafeHrefs = [
      'javascript:alert(1)',
      'data:text/html,x',
      'mailto:a@b.co',
      'not a url',
      'https://user:pw@example.com/',
    ];
    const text = '  keep every character ✨  ';

    for (const href of unsafeHrefs) {
      const single = mapSingleRichText(makeItem({ plainText: text, href }));
      expect(single.span.text).toBe(text);
      expect(single.span.link).toBeNull();
      expect(single.isLinkCandidate).toBe(true);
      expect(single.linkResolved).toBe(false);
    }

    const batch = mapNotionRichText(unsafeHrefs.map((href) => makeItem({ plainText: text, href })));
    expect(batch.linksTotal).toBe(5);
    expect(batch.linksResolved).toBe(0);
    expect(batch.spans.map((span) => span.text)).toEqual(unsafeHrefs.map(() => text));
    for (const span of batch.spans) {
      expect(span.link).toBeNull();
    }
  });

  it('counts mixed batches honestly so rejected links lower link resolution', () => {
    const result = mapNotionRichText([
      makeItem({ plainText: 'safe', href: 'https://example.com/' }),
      makeItem({ plainText: 'unsafe', href: 'javascript:alert(2)' }),
      makeItem({ plainText: 'plain', href: null }),
      makeItem({ plainText: 'unsafe2', href: 'mailto:x@y.z' }),
    ]);
    expect(result.spans.map((span) => span.text)).toEqual(['safe', 'unsafe', 'plain', 'unsafe2']);
    expect(result.linksTotal).toBe(3);
    expect(result.linksResolved).toBe(1);
  });

  it('handles empty input deterministically', () => {
    expect(mapNotionRichText([])).toEqual({ spans: [], linksTotal: 0, linksResolved: 0 });
  });

  it('copies annotations so later input mutation cannot change mapped spans', () => {
    const mutableAnnotations = {
      bold: true,
      italic: false,
      strikethrough: false,
      underline: false,
      code: false,
      color: 'red',
    };
    const item: NotionRichTextInput = {
      plainText: 'immutable annotations',
      href: null,
      annotations: mutableAnnotations,
    };
    const { span } = mapSingleRichText(item);

    mutableAnnotations.bold = false;
    mutableAnnotations.color = 'gray';

    expect(span.annotations).toEqual({
      bold: true,
      italic: false,
      strikethrough: false,
      underline: false,
      code: false,
      color: 'red',
    });
    expect(span.annotations).not.toBe(mutableAnnotations);
  });

  it('gives each mapped span its own annotations object reference', () => {
    const item = makeItem({ href: null });
    const { spans } = mapNotionRichText([item, item]);
    const [first, second] = spans;
    expect(first).toBeDefined();
    expect(second).toBeDefined();
    expect(first?.annotations).not.toBe(second?.annotations);

    if (first && second) {
      Object.assign(first.annotations, { bold: false });
      expect(first.annotations.bold).toBe(false);
      expect(second.annotations.bold).toBe(true);
    }
  });
});

describe('rich-text public re-exports', () => {
  it('exposes new mappers alongside unchanged block mapping helpers', () => {
    expect(typeof isSafeRichTextHref).toBe('function');
    expect(typeof mapSingleRichText).toBe('function');
    expect(typeof mapNotionRichText).toBe('function');
    expect(NOTION_BLOCK_MAP.paragraph).toBe('paragraph');
    expect(NOTION_BLOCK_MAP.unsupported).toBe('unsupported');
    expect(isNativeMapping('paragraph')).toBe(true);
    expect(isNativeMapping('unsupported')).toBe(false);
  });
});
