import { describe, expect, it } from 'vitest';
import { BLOCK_TYPES } from '@notnote/shared';
import type { RichTextAnnotations, RichTextSpan } from '@notnote/shared';
import { BLOCK_CAPABILITIES, isTextBlock, richTextToHtml, supportsChildren } from '../src/index';

describe('editor block registry', () => {
  it('covers every declared block type', () => {
    for (const type of BLOCK_TYPES) {
      expect(BLOCK_CAPABILITIES[type]).toBeDefined();
    }
  });

  it('marks containers as supporting children', () => {
    expect(supportsChildren('toggle')).toBe(true);
    expect(supportsChildren('columns')).toBe(true);
    expect(supportsChildren('divider')).toBe(false);
  });

  it('identifies text-bearing blocks', () => {
    expect(isTextBlock('paragraph')).toBe(true);
    expect(isTextBlock('image')).toBe(false);
  });
});

describe('richTextToHtml', () => {
  const plain: RichTextAnnotations = {
    bold: false,
    italic: false,
    strikethrough: false,
    underline: false,
    code: false,
    color: 'default',
  };

  const span = (
    text: string,
    annotations: Partial<RichTextAnnotations> = {},
    link: string | null = null,
  ): RichTextSpan => ({ text, annotations: { ...plain, ...annotations }, link });

  const baseColors = [
    'gray',
    'brown',
    'orange',
    'yellow',
    'green',
    'blue',
    'purple',
    'pink',
    'red',
  ];

  it('keeps text, marks, colors and links of a paragraph', () => {
    const url = 'https://example.com/?a=1&b=2';

    expect(
      richTextToHtml([
        { text: 'Read ', annotations: plain, link: null },
        { text: 'the plan', annotations: { ...plain, bold: true }, link: url },
        { text: ' & notes', annotations: plain, link: url },
        { text: '\nToday', annotations: { ...plain, color: 'red_background' }, link: null },
      ]),
    ).toBe(
      'Read <a href="https://example.com/?a=1&amp;b=2"><strong>the plan</strong> &amp; notes</a><span data-color="red_background"><br>Today</span>',
    );
  });

  it.each([
    ['bold', span('a', { bold: true }), '<strong>a</strong>'],
    ['italic', span('a', { italic: true }), '<em>a</em>'],
    ['strikethrough', span('a', { strikethrough: true }), '<s>a</s>'],
    ['underline', span('a', { underline: true }), '<u>a</u>'],
    ['code', span('a', { code: true }), '<code>a</code>'],
    ['link', span('a', {}, '/p'), '<a href="/p">a</a>'],
  ])('writes the element for %s alone', (_name, input, expected) => {
    expect(richTextToHtml([input])).toBe(expected);
  });

  it('nests all elements in a fixed order', () => {
    const everything = span(
      'a',
      {
        code: true,
        underline: true,
        strikethrough: true,
        italic: true,
        bold: true,
        color: 'red',
      },
      '/p',
    );

    expect(richTextToHtml([everything])).toBe(
      '<a href="/p"><span data-color="red"><strong><em><s><u><code>a</code></u></s></em></strong></span></a>',
    );
  });

  it('writes one link over several spans', () => {
    expect(
      richTextToHtml([
        span('a', {}, '/p'),
        span('b', { bold: true }, '/p'),
        span('c', { italic: true }, '/p'),
      ]),
    ).toBe('<a href="/p">a<strong>b</strong><em>c</em></a>');
  });

  it('writes two links for two addresses in a row', () => {
    expect(richTextToHtml([span('a', {}, '/p'), span('b', {}, '/q')])).toBe(
      '<a href="/p">a</a><a href="/q">b</a>',
    );
  });

  it('writes two elements for two colors in a row', () => {
    expect(richTextToHtml([span('a', { color: 'red' }), span('b', { color: 'blue' })])).toBe(
      '<span data-color="red">a</span><span data-color="blue">b</span>',
    );
  });

  it('shares only the outer elements that both spans begin with', () => {
    expect(
      richTextToHtml([span('a', { bold: true, italic: true }), span('b', { bold: true })]),
    ).toBe('<strong><em>a</em>b</strong>');
    expect(
      richTextToHtml([span('a', { bold: true, italic: true }), span('b', { italic: true })]),
    ).toBe('<strong><em>a</em></strong><em>b</em>');
  });

  it('shares elements across a refused link', () => {
    expect(
      richTextToHtml([span('a', { bold: true }, 'javascript:alert(1)'), span('b', { bold: true })]),
    ).toBe('<strong>ab</strong>');
  });

  it.each([...baseColors, ...baseColors.map((color) => `${color}_background`), 'teal', 'Default'])(
    'keeps the color name %s',
    (color) => {
      expect(richTextToHtml([span('a', { color })])).toBe(`<span data-color="${color}">a</span>`);
    },
  );

  it.each(['default', 'default_background', ''])('writes no element for the color %j', (color) => {
    expect(richTextToHtml([span('a', { color })])).toBe('a');
  });

  it('escapes special characters in text', () => {
    expect(richTextToHtml([span('&<>\u00a0"\'&lt;')])).toBe('&amp;&lt;&gt;&nbsp;"\'&amp;lt;');
  });

  it('escapes special characters in a link', () => {
    expect(richTextToHtml([span('a', {}, '/&<>\u00a0"\'&lt;')])).toBe(
      '<a href="/&amp;&lt;&gt;&nbsp;&quot;\'&amp;lt;">a</a>',
    );
  });

  it('escapes special characters in a color', () => {
    expect(richTextToHtml([span('a', { color: '&<>\u00a0"\'&lt;' })])).toBe(
      '<span data-color="&amp;&lt;&gt;&nbsp;&quot;\'&amp;lt;">a</span>',
    );
  });

  it.each([
    'http://a.example/b',
    'https://a.example/b',
    'ftp://a.example/b',
    'ftps://a.example/b',
    'mailto:a@b.example',
    'tel:+123',
    'callto:+123',
    'sms:+123',
    'cid:part',
    'xmpp:a@b.example',
    'HTTPS://A.example',
    'MailTo:a@b.example',
    '/p',
    'page.html',
    '#part',
    '?q=1',
    '//a.example/b',
    ' /p ',
  ])('writes the link %j as it came', (link) => {
    expect(richTextToHtml([span('a', {}, link)])).toBe(`<a href="${link}">a</a>`);
  });

  it.each([
    'javascript:alert(1)',
    'data:text/html,a',
    'vbscript:a',
    'file:///a',
    'blob:https://a.example/b',
    'notion://a.example/b',
    'JavaScript:alert(1)',
    '  javascript:alert(1)',
    '\u0001javascript:alert(1)',
    'java\nscript:alert(1)',
    'java\tscript:alert(1)',
    '\u00a0javascript:alert(1)',
    '\ufeffjavascript:alert(1)',
    'https://',
    'http://[',
    '',
    ' ',
    '\n',
  ])('refuses the link %j and keeps the text and its marks', (link) => {
    expect(richTextToHtml([span('a', { bold: true, color: 'red' }, link)])).toBe(
      '<span data-color="red"><strong>a</strong></span>',
    );
  });

  it('keeps an entity in a link from becoming a scheme', () => {
    expect(richTextToHtml([span('a', {}, 'javascript&colon;alert(1)')])).toBe(
      '<a href="javascript&amp;colon;alert(1)">a</a>',
    );
  });

  it.each(['\n', '\r\n', '\r'])('writes one <br> for the line break %j', (lineBreak) => {
    expect(richTextToHtml([span(`a${lineBreak}b`)])).toBe('a<br>b');
  });

  it('writes one <br> for each of several line breaks', () => {
    expect(richTextToHtml([span('\n\n\r\n\r\r')])).toBe('<br><br><br><br><br>');
  });

  it('gives an empty string for an empty list', () => {
    expect(richTextToHtml([])).toBe('');
  });

  it('skips a span with empty text', () => {
    expect(richTextToHtml([span('', { bold: true, color: 'red' }, '/p')])).toBe('');
    expect(richTextToHtml([span('a', {}, '/p'), span(''), span('b', {}, '/p')])).toBe(
      '<a href="/p">ab</a>',
    );
  });

  it('does not change the input', () => {
    const input = [span('a\n&', { bold: true, color: 'red' }, '/p?a&b'), span(''), span('b')];
    const copy = structuredClone(input);
    for (const item of input) {
      Object.freeze(item.annotations);
      Object.freeze(item);
    }
    Object.freeze(input);

    expect(richTextToHtml(input)).toBe(
      '<a href="/p?a&amp;b"><span data-color="red"><strong>a<br>&amp;</strong></span></a>b',
    );
    expect(input).toEqual(copy);
  });

  it.each([
    '<script>alert(1)</script>',
    '"><img src=x onerror=alert(1)>',
    '" onclick="alert(1)',
    '</a></span><script>alert(1)</script>',
    '&lt;script&gt;',
    '\u0000<\nsvg onload=alert(1)>',
    '<!--',
  ])('lets %j add no markup', (hostile) => {
    const allowedTags =
      /<a href="[^"<>]*">|<span data-color="[^"<>]*">|<\/(?:a|span)>|<\/?(?:strong|em|s|u|code)>|<br>/g;

    const inText = richTextToHtml([span(hostile, { bold: true })]);
    expect(inText.replace(allowedTags, '')).not.toMatch(/[<>]/);

    const inAttributes = richTextToHtml([span('a', { color: hostile }, `/${hostile}`)]);
    expect(inAttributes).toMatch(/^<a href="[^"<>]*"><span data-color="[^"<>]*">a<\/span><\/a>$/);
    expect(inAttributes.replace(allowedTags, '')).toBe('a');
  });
});
