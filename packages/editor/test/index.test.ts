import { describe, expect, it } from 'vitest';
import { BLOCK_TYPES } from '@notnote/shared';
import type { RichTextAnnotations, RichTextSpan } from '@notnote/shared';
import {
  BLOCK_CAPABILITIES,
  isTextBlock,
  richTextToHtml,
  richTextToMarkdown,
  supportsChildren,
} from '../src/index';
import { htmlToRichText } from '../src/index';
import { notionInlineHtmlToRichText } from '../src/index';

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

describe('richTextToMarkdown', () => {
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

  it('returns an empty string for an empty list and skips empty spans', () => {
    expect(richTextToMarkdown([])).toBe('');
    expect(
      richTextToMarkdown([
        span(''),
        span('a', { bold: true }),
        span('', { bold: true, color: 'red' }, '/p'),
        span('b', { bold: true }),
      ]),
    ).toBe('**ab**');
  });

  it('keeps whitespace-only spans without wrappers', () => {
    expect(richTextToMarkdown([span(' ')])).toBe(' ');
    expect(richTextToMarkdown([span('  ', { bold: true, color: 'red' }, '/p')])).toBe('  ');
    expect(richTextToMarkdown([span('\n', { code: true })])).toBe('<br>');
  });

  it.each([
    ['bold', span('a', { bold: true }), '**a**'],
    ['italic', span('a', { italic: true }), '*a*'],
    ['strikethrough', span('a', { strikethrough: true }), '~~a~~'],
    ['underline', span('a', { underline: true }), '<u>a</u>'],
    ['code', span('a', { code: true }), '`a`'],
    ['color', span('a', { color: 'red' }), '<span data-color="red">a</span>'],
    ['link', span('a', {}, '/p'), '[a](/p)'],
  ])('writes the Markdown for %s alone', (_name, input, expected) => {
    expect(richTextToMarkdown([input])).toBe(expected);
  });

  it('nests all marks in the fixed order', () => {
    const everything = span(
      'a',
      {
        code: false,
        underline: true,
        strikethrough: true,
        italic: true,
        bold: true,
        color: 'red',
      },
      '/p',
    );
    expect(richTextToMarkdown([everything])).toBe(
      '[<span data-color="red">***~~<u>a</u>~~***</span>](/p)',
    );
    const withCode = span(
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
    expect(richTextToMarkdown([withCode])).toBe(
      '[<span data-color="red">***~~<u>`a`</u>~~***</span>](/p)',
    );
  });

  it('orders wrappers from outermost to innermost', () => {
    expect(richTextToMarkdown([span('a', { bold: true, italic: true })])).toBe('***a***');
    expect(richTextToMarkdown([span('a', { bold: true, color: 'red' })])).toBe(
      '<span data-color="red">**a**</span>',
    );
    expect(richTextToMarkdown([span('a', { code: true }, '/p')])).toBe('[`a`](/p)');
    expect(richTextToMarkdown([span('a', { underline: true, italic: true })])).toBe('*<u>a</u>*');
    expect(richTextToMarkdown([span('a', { strikethrough: true, bold: true })])).toBe('**~~a~~**');
  });

  it('keeps shared outer wrappers open and closes only unshared ones', () => {
    expect(
      richTextToMarkdown([span('a', { bold: true, italic: true }), span('b', { bold: true })]),
    ).toBe('***a*b**');
    expect(
      richTextToMarkdown([span('a', { bold: true }), span('b', { bold: true, italic: true })]),
    ).toBe('**a*b***');
    expect(richTextToMarkdown([span('a', {}, '/p'), span('b', { bold: true }, '/p')])).toBe(
      '[a**b**](/p)',
    );
    expect(
      richTextToMarkdown([span('a', { color: 'red' }), span('b', { color: 'red', bold: true })]),
    ).toBe('<span data-color="red">a**b**</span>');
    expect(richTextToMarkdown([span('a', {}, '/p'), span('b', {}, '/q')])).toBe('[a](/p)[b](/q)');
    expect(richTextToMarkdown([span('a', { color: 'red' }), span('b', { color: 'blue' })])).toBe(
      '<span data-color="red">a</span><span data-color="blue">b</span>',
    );
  });

  it('shares outer wrappers across a code span', () => {
    expect(
      richTextToMarkdown([span('a', { bold: true, code: true }), span('b', { bold: true })]),
    ).toBe('**`a`b**');
  });

  it('merges adjacent spans that render identically', () => {
    expect(richTextToMarkdown([span('a', { bold: true }), span('b', { bold: true })])).toBe(
      '**ab**',
    );
    expect(richTextToMarkdown([span('a ', { bold: true }), span(' b', { bold: true })])).toBe(
      '**a  b**',
    );
    expect(
      richTextToMarkdown([
        span('a`', { bold: true, code: true }),
        span('b', { bold: true, code: true }),
      ]),
    ).toBe('**``a`b``**');
    expect(
      richTextToMarkdown([
        span('a', { bold: true }),
        span('', { bold: true }),
        span('b', { bold: true }),
      ]),
    ).toBe('**ab**');
  });

  it('does not merge whitespace-only spans into formatted neighbours', () => {
    expect(
      richTextToMarkdown([
        span('a', { bold: true }),
        span(' ', { bold: true }),
        span('b', { bold: true }),
      ]),
    ).toBe('**a** **b**');
    expect(
      richTextToMarkdown([span('a'), span(' ', { bold: true, color: 'red' }), span('b')]),
    ).toBe('a b');
  });

  it('merges default colours and refused links into neighbours', () => {
    expect(
      richTextToMarkdown([
        span('a', { color: 'default' }),
        span('b', { color: 'default_background' }),
        span('c', { color: '' }),
      ]),
    ).toBe('abc');
    expect(
      richTextToMarkdown([
        span('a', { bold: true }, 'javascript:alert(1)'),
        span('b', { bold: true }),
      ]),
    ).toBe('**ab**');
    expect(
      richTextToMarkdown([span('a', { bold: true }, '/p'), span('b', { bold: true }, '/q')]),
    ).toBe('[**a**](/p)[**b**](/q)');
  });

  it.each([...baseColors, ...baseColors.map((color) => `${color}_background`), 'teal', 'Default'])(
    'keeps the color name %s',
    (color) => {
      expect(richTextToMarkdown([span('a', { color })])).toBe(
        `<span data-color="${color}">a</span>`,
      );
    },
  );

  it.each(['default', 'default_background', ''])('writes no element for the color %j', (color) => {
    expect(richTextToMarkdown([span('a', { color })])).toBe('a');
  });

  it('moves edge whitespace outside emphasis wrappers', () => {
    expect(richTextToMarkdown([span('  bold  ', { bold: true })])).toBe('  **bold**  ');
    expect(richTextToMarkdown([span(' a ', { italic: true })])).toBe(' *a* ');
    expect(richTextToMarkdown([span(' a ', { strikethrough: true })])).toBe(' ~~a~~ ');
    expect(richTextToMarkdown([span('\u00a0a\u00a0', { bold: true })])).toBe('\u00a0**a**\u00a0');
  });

  it('moves edge whitespace outside emphasis wrappers but keeps outer wrappers', () => {
    expect(richTextToMarkdown([span(' a ', { bold: true }, '/p')])).toBe('[ **a** ](/p)');
    expect(richTextToMarkdown([span(' a ', { bold: true, color: 'red' })])).toBe(
      '<span data-color="red"> **a** </span>',
    );
    expect(richTextToMarkdown([span(' a ', { bold: true, underline: true })])).toBe(
      ' **<u>a</u>** ',
    );
  });

  it('keeps shared link and colour wrappers open across peeled whitespace', () => {
    expect(richTextToMarkdown([span('a', {}, '/p'), span(' b', { bold: true }, '/p')])).toBe(
      '[a **b**](/p)',
    );
    expect(
      richTextToMarkdown([span('a', { color: 'red' }), span(' b', { bold: true, color: 'red' })]),
    ).toBe('<span data-color="red">a **b**</span>');
    expect(richTextToMarkdown([span('a ', { bold: true }, '/p'), span('b', {}, '/p')])).toBe(
      '[**a** b](/p)',
    );
    expect(
      richTextToMarkdown([span('a ', { bold: true, color: 'red' }), span('b', { color: 'red' })]),
    ).toBe('<span data-color="red">**a** b</span>');
  });

  it('keeps edge spaces inside non-emphasis wrappers', () => {
    expect(richTextToMarkdown([span(' a ', {}, '/p')])).toBe('[ a ](/p)');
    expect(richTextToMarkdown([span(' a ', { color: 'red' })])).toBe(
      '<span data-color="red"> a </span>',
    );
    expect(richTextToMarkdown([span(' a ', { underline: true })])).toBe('<u> a </u>');
  });

  it('keeps edge spaces of code spans and wraps them with emphasis', () => {
    expect(richTextToMarkdown([span(' a ', { code: true })])).toBe('`  a  `');
    expect(richTextToMarkdown([span(' a ', { bold: true, code: true })])).toBe('**`  a  `**');
    expect(richTextToMarkdown([span('a\n', { bold: true })])).toBe('**a**<br>');
    expect(richTextToMarkdown([span('\na', { bold: true })])).toBe('<br>**a**');
    expect(richTextToMarkdown([span('a\n', { code: true })])).toBe('`a `');
    expect(richTextToMarkdown([span('\na', { code: true })])).toBe('` a`');
  });

  it.each([
    ['\\', '\\\\'],
    ['`', '\\`'],
    ['*', '\\*'],
    ['_', '\\_'],
    ['[', '\\['],
    [']', '\\]'],
    ['<', '\\<'],
    ['>', '\\>'],
    ['~', '\\~'],
    ['|', '\\|'],
    ['&', '\\&'],
  ])('escapes %j in plain text', (input, expected) => {
    expect(richTextToMarkdown([span(input)])).toBe(expected);
  });

  it('escapes the same characters inside marks, colours, underline and link text', () => {
    expect(richTextToMarkdown([span('*_&', { bold: true })])).toBe('**\\*\\_\\&**');
    expect(richTextToMarkdown([span('*_&', { color: 'red' })])).toBe(
      '<span data-color="red">\\*\\_\\&</span>',
    );
    expect(richTextToMarkdown([span('*_&', { underline: true })])).toBe('<u>\\*\\_\\&</u>');
    expect(richTextToMarkdown([span('*_&', {}, '/p')])).toBe('[\\*\\_\\&](/p)');
  });

  it('leaves ordinary punctuation and non-ASCII text unchanged', () => {
    const text = '! " # $ % \' ( ) , . / : ; = ? @ ^ { } + - 0-9 aZ é 😀';
    expect(richTextToMarkdown([span(text)])).toBe(text);
  });

  it.each([
    ['# heading', '\\# heading'],
    ['> quote', '\\> quote'],
    ['+ item', '\\+ item'],
    ['= underline', '\\= underline'],
    ['- item', '\\- item'],
    ['#hashtag', '\\#hashtag'],
    ['-5', '\\-5'],
    ['+1', '\\+1'],
    ['=x', '\\=x'],
  ])('escapes the line-start marker in %j', (input, expected) => {
    expect(richTextToMarkdown([span(input)])).toBe(expected);
  });

  it('escapes line-start markers after a line break', () => {
    expect(richTextToMarkdown([span('a\n# b')])).toBe('a<br>\\# b');
    expect(richTextToMarkdown([span('a\r\n# b')])).toBe('a<br>\\# b');
    expect(richTextToMarkdown([span('a\r# b')])).toBe('a<br>\\# b');
    expect(richTextToMarkdown([span('a\n1. x')])).toBe('a<br>1\\. x');
  });

  it('treats zero to three leading spaces as a line start and four spaces or a tab as not', () => {
    expect(richTextToMarkdown([span(' # b')])).toBe(' \\# b');
    expect(richTextToMarkdown([span('   # b')])).toBe('   \\# b');
    expect(richTextToMarkdown([span('    # b')])).toBe('    # b');
    expect(richTextToMarkdown([span('\t# b')])).toBe('\t# b');
    expect(richTextToMarkdown([span('   - x')])).toBe('   \\- x');
    expect(richTextToMarkdown([span('    - x')])).toBe('    - x');
  });

  it('tracks the line start across spans, wrappers, code and peeled spaces', () => {
    expect(richTextToMarkdown([span('a'), span('# b')])).toBe('a# b');
    expect(richTextToMarkdown([span('a\n'), span('# b', { bold: true })])).toBe('a<br>**\\# b**');
    expect(richTextToMarkdown([span('# b', { bold: true })])).toBe('**\\# b**');
    expect(richTextToMarkdown([span('x', { code: true }), span('# b')])).toBe('`x`# b');
    expect(richTextToMarkdown([span('  # b', { bold: true })])).toBe('  **\\# b**');
    expect(richTextToMarkdown([span('    # b', { bold: true })])).toBe('    **# b**');
    expect(richTextToMarkdown([span('\n# b', { bold: true })])).toBe('<br>**\\# b**');
  });

  it.each([
    ['1. x', '1\\. x'],
    ['0) x', '0\\) x'],
    ['123456789. x', '123456789\\. x'],
    ['1.', '1\\.'],
    ['1. ', '1\\. '],
    ['1.\n', '1\\.<br>'],
    ['  1. x', '  1\\. x'],
  ])('escapes the ordered-list marker in %j', (input, expected) => {
    expect(richTextToMarkdown([span(input)])).toBe(expected);
  });

  it.each(['1.5', '1.x', '1234567890. x', '1.\u00a0x', 'a1. x', '    1. x', '\t1. x'])(
    'leaves the non-marker %j unchanged',
    (input) => {
      expect(richTextToMarkdown([span(input)])).toBe(input);
    },
  );

  it('escapes an ordered-list marker at the end of a group before a wrapper', () => {
    expect(richTextToMarkdown([span('a\n'), span('1.', { bold: true })])).toBe('a<br>**1\\.**');
  });

  it('recognises ordered-list markers split across groups', () => {
    expect(richTextToMarkdown([span('1', { bold: true }), span('. x')])).toBe('**1**\\. x');
    expect(richTextToMarkdown([span('1.', { bold: true }), span('x')])).toBe('**1.**x');
    expect(richTextToMarkdown([span('1'), span('. x', { bold: true })])).toBe('1**\\. x**');
    expect(richTextToMarkdown([span('1', { bold: true }), span('2. x')])).toBe('**1**2\\. x');
    expect(richTextToMarkdown([span('1234', { bold: true }), span('56789. x')])).toBe(
      '**1234**56789\\. x',
    );
    expect(richTextToMarkdown([span('12345', { bold: true }), span('67890. x')])).toBe(
      '**12345**67890. x',
    );
    expect(richTextToMarkdown([span('1.\u00a0', { bold: true })])).toBe('**1.**\u00a0');
  });

  it('escapes ampersands and pipes outside code', () => {
    expect(richTextToMarkdown([span('&amp;')])).toBe('\\&amp;');
    expect(richTextToMarkdown([span('a & b | c')])).toBe('a \\& b \\| c');
    expect(richTextToMarkdown([span('a|b', { code: true })])).toBe('`a|b`');
    expect(richTextToMarkdown([span('&amp;', { code: true })])).toBe('`&amp;`');
  });

  it('preserves tabs, NBSP, BOM, NUL and other controls literally', () => {
    const text = ' \t\u00a0\ufeff\u0000\u0001x';
    expect(richTextToMarkdown([span(text)])).toBe(text);
    expect(richTextToMarkdown([span('a\fb')])).toBe('a\fb');
  });

  it('chooses a code fence longer than any backtick run', () => {
    expect(richTextToMarkdown([span('a', { code: true })])).toBe('`a`');
    expect(richTextToMarkdown([span('a`b', { code: true })])).toBe('``a`b``');
    expect(richTextToMarkdown([span('a```b', { code: true })])).toBe('````a```b````');
  });

  it('pads code spans only when CommonMark requires it', () => {
    expect(richTextToMarkdown([span('`a', { code: true })])).toBe('`` `a ``');
    expect(richTextToMarkdown([span('a`', { code: true })])).toBe('`` a` ``');
    expect(richTextToMarkdown([span('`', { code: true })])).toBe('`` ` ``');
    expect(richTextToMarkdown([span(' a ', { code: true })])).toBe('`  a  `');
    expect(richTextToMarkdown([span(' a', { code: true })])).toBe('` a`');
    expect(richTextToMarkdown([span('a ', { code: true })])).toBe('`a `');
    expect(richTextToMarkdown([span('a  b', { code: true })])).toBe('`a  b`');
  });

  it('turns line endings in code into single spaces', () => {
    expect(richTextToMarkdown([span('a\nb', { code: true })])).toBe('`a b`');
    expect(richTextToMarkdown([span('a\r\nb', { code: true })])).toBe('`a b`');
    expect(richTextToMarkdown([span('a\rb', { code: true })])).toBe('`a b`');
    expect(richTextToMarkdown([span('a\n\nb', { code: true })])).toBe('`a  b`');
  });

  it('does not escape text inside code', () => {
    const raw = '\\*_[]<>~|&';
    expect(richTextToMarkdown([span(raw, { code: true })])).toBe(`\`${raw}\``);
    expect(richTextToMarkdown([span('<script>&', { code: true })])).toBe('`<script>&`');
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
  ])('writes the safe link %j', (link) => {
    expect(richTextToMarkdown([span('a', {}, link)])).toBe(`[a](${link})`);
  });

  it('writes a trimmed link with spaces in angle brackets', () => {
    expect(richTextToMarkdown([span('a', {}, ' /p ')])).toBe('[a](< /p >)');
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
    expect(richTextToMarkdown([span('a', { bold: true, color: 'red' }, link)])).toBe(
      '<span data-color="red">**a**</span>',
    );
  });

  it.each(['https://a.example/\nb', 'https://a.example/\rb', 'https://a.example/\r\nb'])(
    'drops a link destination with the line break %j',
    (link) => {
      expect(richTextToMarkdown([span('a', { bold: true }, link)])).toBe('**a**');
    },
  );

  it.each([
    ['/a b', '</a b>'],
    ['/a(b)', '</a(b)>'],
    ['/a<b>', '</a\\<b\\>>'],
    ['/a b\\&c', '</a b\\\\\\&c>'],
    ['/a\tb', '</a\tb>'],
    ['/a\u0001b', '</a\u0001b>'],
    ['/a\u007fb', '</a\u007fb>'],
    ['/a\u00a0b', '/a\u00a0b'],
  ])('encodes the destination %j as %j', (link, destination) => {
    expect(richTextToMarkdown([span('a', {}, link)])).toBe(`[a](${destination})`);
  });

  it('escapes backslashes and ampersands in bare destinations', () => {
    expect(richTextToMarkdown([span('a', {}, 'https://example.com/?a=1&b=2')])).toBe(
      '[a](https://example.com/?a=1\\&b=2)',
    );
    expect(richTextToMarkdown([span('a', {}, '/a\\b')])).toBe('[a](/a\\\\b)');
    expect(richTextToMarkdown([span('a', {}, 'javascript&colon;alert')])).toBe(
      '[a](javascript\\&colon;alert)',
    );
    expect(richTextToMarkdown([span('a', {}, 'javascript&colon;alert(1)')])).toBe(
      '[a](<javascript\\&colon;alert(1)>)',
    );
  });

  it('escapes link text and turns line breaks in it into <br>', () => {
    expect(richTextToMarkdown([span('a*b]c\nd', {}, '/p')])).toBe('[a\\*b\\]c<br>d](/p)');
    expect(richTextToMarkdown([span('# b', {}, '/p')])).toBe('[\\# b](/p)');
    expect(richTextToMarkdown([span('1. x', {}, '/p')])).toBe('[1\\. x](/p)');
    expect(richTextToMarkdown([span(' ', {}, '/p')])).toBe(' ');
  });

  it.each(['\n', '\r\n', '\r'])('writes one <br> for the line break %j', (lineBreak) => {
    expect(richTextToMarkdown([span(`a${lineBreak}b`)])).toBe('a<br>b');
  });

  it('normalises CRLF split across spans into one line break', () => {
    expect(richTextToMarkdown([span('a\r', { bold: true }), span('\nb')])).toBe('**a**<br>b');
    expect(richTextToMarkdown([span('a\r'), span('\nb', { bold: true })])).toBe('a<br>**b**');
    expect(
      richTextToMarkdown([span('a\r', { bold: true }), span('', { italic: true }), span('\nb')]),
    ).toBe('**a**<br>b');
    expect(richTextToMarkdown([span('\r', { bold: true }), span('\n')])).toBe('<br>');
  });

  it('writes one <br> for each of several line breaks and never returns line endings', () => {
    expect(richTextToMarkdown([span('\n\n\r\n\r\r')])).toBe('<br><br><br><br><br>');
    expect(
      richTextToMarkdown([
        span('a\nb', { bold: true }),
        span('c\r\nd', { color: 'red' }, '/p'),
        span('e\rf', { code: true }),
        span('g\nh', { underline: true }),
      ]),
    ).not.toMatch(/[\r\n]/);
  });

  it('escapes the colour attribute and encodes line endings', () => {
    expect(richTextToMarkdown([span('a', { color: 'a\nb\rc' })])).toBe(
      '<span data-color="a&#10;b&#13;c">a</span>',
    );
    expect(richTextToMarkdown([span('a', { color: '&<>"\u00a0\n' })])).toBe(
      '<span data-color="&amp;&lt;&gt;&quot;&nbsp;&#10;">a</span>',
    );
    const output = richTextToMarkdown([span('a', { color: 'a\n# b' })]);
    expect(output).toBe('<span data-color="a&#10;# b">a</span>');
    expect(output).not.toMatch(/[\r\n]/);
  });

  it('never emits unsafe raw HTML for hostile input', () => {
    const hostileInputs = [
      '<script>alert(1)</script>',
      '"><img src=x onerror=alert(1)>',
      '" onclick="alert(1)',
      '</a></span><script>alert(1)</script>',
      '&lt;script&gt;',
      '\u0000<\nsvg onload=alert(1)>',
      '<!--',
    ];
    const allowedTags = /<span data-color="[^"<>]*">|<\/span>|<u>|<\/u>|<br>/g;

    for (const hostile of hostileInputs) {
      const inText = richTextToMarkdown([span(hostile, { bold: true, underline: true })]);
      expect(inText.replace(allowedTags, '')).not.toMatch(/(?<!\\)[<>]/);

      const inColor = richTextToMarkdown([span('a', { color: hostile })]);
      expect(inColor).toMatch(/^<span data-color="[^"<>]*">a<\/span>$/);

      const inLink = richTextToMarkdown([span('a', {}, `/${hostile}`)]);
      expect(inLink).not.toMatch(/[\r\n]/);
    }
  });

  it('escapes hostile text and colour values exactly', () => {
    expect(richTextToMarkdown([span('<script>alert(1)</script>', { bold: true })])).toBe(
      '**\\<script\\>alert(1)\\</script\\>**',
    );
    expect(richTextToMarkdown([span('a', { color: '"><img src=x>' })])).toBe(
      '<span data-color="&quot;&gt;&lt;img src=x&gt;">a</span>',
    );
  });

  it('is deterministic and does not change the input', () => {
    const input = [
      span('a\n&', { bold: true, color: 'red' }, '/p?a&b'),
      span('', { italic: true }, '/q'),
      span(' b ', { code: true }, '/r'),
      span('  ', { underline: true }),
    ];
    const copy = structuredClone(input);
    for (const item of input) {
      Object.freeze(item.annotations);
      Object.freeze(item);
    }
    Object.freeze(input);

    const first = richTextToMarkdown(input);
    const second = richTextToMarkdown(input);
    expect(first).toBe(second);
    expect(input).toEqual(copy);
    expect(first).not.toMatch(/[\r\n]/);
  });

  it('matches the full example', () => {
    const url = 'https://example.com/?a=1&b=2';
    const result = richTextToMarkdown([
      span('Read '),
      span('the plan', { bold: true }, url),
      span(' & notes', {}, url),
      span('\nToday', { color: 'red_background' }),
      span('  bold  ', { bold: true }),
      span(
        ' all marks ',
        {
          bold: true,
          italic: true,
          strikethrough: true,
          underline: true,
          color: 'red',
        },
        '/p',
      ),
      span('code `x`', { code: true }),
      span('\n1. not a list\n# not heading'),
      span('a_b*c[d]e<f>g~h|i&j\\k`l'),
      span('site', {}, '/my page(1)<x>'),
      span('x', { bold: true }, 'javascript:alert(1)'),
      span('a\nb', { code: true }),
      span('  ', { bold: true }),
      span('', { bold: true, color: 'red' }, '/p'),
      span('End'),
    ]);
    expect(result).toBe(
      'Read [**the plan** \\& notes](https://example.com/?a=1\\&b=2)<span data-color="red_background"><br>Today</span>  **bold**  [<span data-color="red"> ***~~<u>all marks</u>~~*** </span>](/p)`` code `x` ``<br>1\\. not a list<br>\\# not headinga\\_b\\*c\\[d\\]e\\<f\\>g\\~h\\|i\\&j\\\\k\\`l[site](</my page(1)\\<x\\>>)**x**`a b`  End',
    );
    expect(result).not.toMatch(/[\r\n]/);
  });

  it('handles a large input under 2,000 ms', () => {
    const spans: RichTextSpan[] = [];
    for (let index = 0; index < 50_000; index += 1) {
      spans.push(span('a'));
      spans.push(span('b', { bold: true }));
    }
    spans.push(span('\\*'.repeat(50_000)));
    spans.push(span('`'.repeat(100_000), { code: true }));

    const started = performance.now();
    const result = richTextToMarkdown(spans);
    const elapsed = performance.now() - started;

    expect(result.startsWith('a**b**a**b**')).toBe(true);
    expect(result.includes('\\\\\\*'.repeat(1000))).toBe(true);
    const fence = '`'.repeat(100_001);
    const content = '`'.repeat(100_000);
    expect(result.endsWith(`${fence} ${content} ${fence}`)).toBe(true);
    expect(elapsed).toBeLessThan(2_000);
  });
});

describe('htmlToRichText', () => {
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

  const roundTrip = (spans: RichTextSpan[]): RichTextSpan[] =>
    htmlToRichText(richTextToHtml(spans));

  it('returns an empty list for an empty string', () => {
    expect(htmlToRichText('')).toEqual([]);
  });

  it('parses plain text into one span with default annotations and no link', () => {
    expect(htmlToRichText('plain text')).toEqual([span('plain text')]);
    expect(Object.keys(htmlToRichText('a')[0]?.annotations ?? {}).sort()).toEqual([
      'bold',
      'code',
      'color',
      'italic',
      'strikethrough',
      'underline',
    ]);
  });

  it('turns br into a line break and ignores stray end br', () => {
    expect(htmlToRichText('<br>')).toEqual([span('\n')]);
    expect(htmlToRichText('<BR/>')).toEqual([span('\n')]);
    expect(htmlToRichText('a<br>b')).toEqual([span('a\nb')]);
    expect(htmlToRichText('<br><br>')).toEqual([span('\n\n')]);
    expect(htmlToRichText('a</br>b')).toEqual([span('ab')]);
  });

  it('keeps active marks, links, and colors across br', () => {
    expect(htmlToRichText('<strong>a<br>b</strong>')).toEqual([span('a\nb', { bold: true })]);
    expect(htmlToRichText('<a href="/x">a<br>b</a>')).toEqual([span('a\nb', {}, '/x')]);
    expect(htmlToRichText('<span data-color="red">a<br>b</span>')).toEqual([
      span('a\nb', { color: 'red' }),
    ]);
    expect(
      htmlToRichText('<strong><a href="/x"><span data-color="red">a<br>b</span></a></strong>'),
    ).toEqual([span('a\nb', { bold: true, color: 'red' }, '/x')]);
  });

  it.each([
    ['strong', 'bold'],
    ['em', 'italic'],
    ['s', 'strikethrough'],
    ['u', 'underline'],
    ['code', 'code'],
  ] as const)('parses %s into its annotation', (tag, annotation) => {
    expect(htmlToRichText(`<${tag}>a</${tag}>`)).toEqual([span('a', { [annotation]: true })]);
  });

  it('parses del into strikethrough', () => {
    expect(htmlToRichText('<del>old</del>')).toEqual([span('old', { strikethrough: true })]);
  });

  it('applies the s mark rules to del', () => {
    expect(htmlToRichText('<DEL>a</del>')).toEqual([span('a', { strikethrough: true })]);
    expect(htmlToRichText('<Del>a</dEl>')).toEqual([span('a', { strikethrough: true })]);
    expect(htmlToRichText('<del><del>a</del>b</del>')).toEqual([
      span('ab', { strikethrough: true }),
    ]);
    expect(htmlToRichText('<del>a</del><del>b</del>')).toEqual([
      span('ab', { strikethrough: true }),
    ]);
    expect(htmlToRichText('<del><strong>ab</del>c</strong>')).toEqual([
      span('ab', { strikethrough: true, bold: true }),
      span('c', { bold: true }),
    ]);
    expect(htmlToRichText('<del>a')).toEqual([span('a', { strikethrough: true })]);
    expect(htmlToRichText('a</del>b')).toEqual([span('ab')]);
    expect(htmlToRichText('<del>a</del foo="x">b')).toEqual([
      span('a', { strikethrough: true }),
      span('b'),
    ]);
    expect(htmlToRichText('<del>a</del/>b')).toEqual([
      span('a', { strikethrough: true }),
      span('b'),
    ]);
    expect(htmlToRichText('<del class="x" data-color="red">a</del>')).toEqual([
      span('a', { strikethrough: true }),
    ]);
  });

  it('treats self-closing del as a no-op and <del/ > as an open tag', () => {
    expect(htmlToRichText('<del/>a')).toEqual([span('a')]);
    expect(htmlToRichText('<del />a')).toEqual([span('a')]);
    expect(htmlToRichText('<del/ >a')).toEqual([span('a', { strikethrough: true })]);
  });

  it('shares one strikethrough counter between s and del', () => {
    expect(htmlToRichText('<del>a</s>b</del>')).toEqual([
      span('a', { strikethrough: true }),
      span('b'),
    ]);
    expect(htmlToRichText('<s>a</del>b</s>')).toEqual([
      span('a', { strikethrough: true }),
      span('b'),
    ]);
  });

  it('handles nested, repeated, and mismatched marks', () => {
    expect(htmlToRichText('<strong><em>a</em></strong>')).toEqual([
      span('a', { bold: true, italic: true }),
    ]);
    expect(htmlToRichText('<strong><strong>a</strong>b</strong>')).toEqual([
      span('ab', { bold: true }),
    ]);
    expect(htmlToRichText('<strong>a</strong><strong>b</strong>')).toEqual([
      span('ab', { bold: true }),
    ]);
    expect(htmlToRichText('<strong><em>ab</strong>c</em>')).toEqual([
      span('ab', { bold: true, italic: true }),
      span('c', { italic: true }),
    ]);
    expect(htmlToRichText('<strong>a<em>b</strong>c</em>')).toEqual([
      span('a', { bold: true }),
      span('b', { bold: true, italic: true }),
      span('c', { italic: true }),
    ]);
    expect(htmlToRichText('<strong>a')).toEqual([span('a', { bold: true })]);
    expect(htmlToRichText('a</strong>b')).toEqual([span('ab')]);
  });

  it.each(['strong', 'em', 's', 'u', 'code'])('treats self-closing <%s/> as a no-op', (tag) => {
    expect(htmlToRichText(`<${tag}/>a`)).toEqual([span('a')]);
    expect(htmlToRichText(`<${tag} />a`)).toEqual([span('a')]);
  });

  it('treats self-closing span and anchor as no-ops', () => {
    expect(htmlToRichText('<span data-color="red"/>a')).toEqual([span('a')]);
    expect(htmlToRichText('<a href="/x"/>a')).toEqual([span('a')]);
  });

  it('only treats a slash immediately before > as self-closing', () => {
    expect(htmlToRichText('<strong/ >a')).toEqual([span('a', { bold: true })]);
    expect(htmlToRichText('<a href=/x/>a</a>')).toEqual([span('a', {}, '/x/')]);
  });

  it('matches tag and end-tag names case-insensitively', () => {
    expect(htmlToRichText('<STRONG>a</strong>')).toEqual([span('a', { bold: true })]);
    expect(htmlToRichText('<Strong>a</sTrOnG>')).toEqual([span('a', { bold: true })]);
    expect(htmlToRichText('<BR>')).toEqual([span('\n')]);
  });

  it('closes marks when end tags carry attributes or a trailing slash', () => {
    expect(htmlToRichText('<strong>a</strong foo="x">b')).toEqual([
      span('a', { bold: true }),
      span('b'),
    ]);
    expect(htmlToRichText('<strong>a</strong/>b')).toEqual([span('a', { bold: true }), span('b')]);
  });

  it('keeps unknown tags transparent', () => {
    expect(htmlToRichText('<div><p>a</p></div>')).toEqual([span('a')]);
    expect(htmlToRichText('<b>i</b><i>u</i>')).toEqual([span('iu')]);
    expect(htmlToRichText('<script>alert(1)</script>')).toEqual([span('alert(1)')]);
    expect(htmlToRichText('<script><strong>x</strong></script>')).toEqual([
      span('x', { bold: true }),
    ]);
    expect(htmlToRichText('<style>a<b>c</b></style>')).toEqual([span('ac')]);
    expect(htmlToRichText('<title>t</title><textarea>a</textarea>')).toEqual([span('ta')]);
  });

  it('skips comments and declarations', () => {
    expect(htmlToRichText('a<!-- comment -->b')).toEqual([span('ab')]);
    expect(htmlToRichText('a<!-->b')).toEqual([span('ab')]);
    expect(htmlToRichText('a<!--->b')).toEqual([span('ab')]);
    expect(htmlToRichText('a<!-- x --!>b')).toEqual([span('ab')]);
    expect(htmlToRichText('a<!-- <!-- -->b')).toEqual([span('ab')]);
    expect(htmlToRichText('a<!-- unclosed')).toEqual([span('a')]);
    expect(htmlToRichText('a<!DOCTYPE html>b')).toEqual([span('ab')]);
    expect(htmlToRichText('a<!bogus>b')).toEqual([span('ab')]);
    expect(htmlToRichText('a<?xml version="1.0"?>b')).toEqual([span('ab')]);
    expect(htmlToRichText('a<!unclosed')).toEqual([span('a')]);
  });

  it('keeps a stray < as text', () => {
    expect(htmlToRichText('a < b')).toEqual([span('a < b')]);
    expect(htmlToRichText('1<2')).toEqual([span('1<2')]);
    expect(htmlToRichText('<>')).toEqual([span('<>')]);
    expect(htmlToRichText('</>')).toEqual([span('</>')]);
    expect(htmlToRichText('< strong>')).toEqual([span('< strong>')]);
    expect(htmlToRichText('<1>')).toEqual([span('<1>')]);
    expect(htmlToRichText('<<strong>x</strong>')).toEqual([span('<'), span('x', { bold: true })]);
  });

  it('treats malformed tags as literal < and keeps scanning', () => {
    expect(htmlToRichText('<strong')).toEqual([span('<strong')]);
    expect(htmlToRichText('<a href="x')).toEqual([span('<a href="x')]);
    expect(htmlToRichText('<a href="x>text')).toEqual([span('<a href="x>text')]);
    expect(htmlToRichText('</strong')).toEqual([span('</strong')]);
  });

  it('reads double-quoted, single-quoted, and unquoted attributes', () => {
    expect(htmlToRichText('<a href="/x">a</a>')).toEqual([span('a', {}, '/x')]);
    expect(htmlToRichText("<a href='/x'>a</a>")).toEqual([span('a', {}, '/x')]);
    expect(htmlToRichText('<a href=/x>a</a>')).toEqual([span('a', {}, '/x')]);
    expect(htmlToRichText('<a href = "/x" >a</a>')).toEqual([span('a', {}, '/x')]);
    expect(htmlToRichText('<a href="/x?a=1>2">a</a>')).toEqual([span('a', {}, '/x?a=1>2')]);
    expect(htmlToRichText('<a HREF="/x">a</a>')).toEqual([span('a', {}, '/x')]);
  });

  it('uses the first duplicate attribute and treats missing values as empty', () => {
    expect(htmlToRichText('<a href="/x" href="/y">a</a>')).toEqual([span('a', {}, '/x')]);
    expect(htmlToRichText('<span data-color="red" data-color="blue">a</span>')).toEqual([
      span('a', { color: 'red' }),
    ]);
    expect(htmlToRichText('<span DATA-COLOR="red">a</span>')).toEqual([
      span('a', { color: 'red' }),
    ]);
    expect(htmlToRichText('<a href>a</a>')).toEqual([span('a')]);
    expect(htmlToRichText('<a href="">a</a>')).toEqual([span('a')]);
    expect(htmlToRichText('<a href="   ">a</a>')).toEqual([span('a')]);
    expect(htmlToRichText('<a href="http://[">a</a>')).toEqual([span('a')]);
  });

  it.each([...baseColors, ...baseColors.map((color) => `${color}_background`), 'teal', 'Default'])(
    'parses span[data-color] for %s',
    (color) => {
      expect(htmlToRichText(`<span data-color="${color}">a</span>`)).toEqual([
        span('a', { color }),
      ]);
    },
  );

  it.each(['default', 'default_background', ''])('normalizes data-color %j to default', (color) => {
    expect(htmlToRichText(`<span data-color="${color}">a</span>`)).toEqual([span('a')]);
  });

  it('parses a boolean data-color as default', () => {
    expect(htmlToRichText('<span data-color>a</span>')).toEqual([span('a')]);
  });

  it('ignores data-color on other tags', () => {
    expect(htmlToRichText('<strong data-color="red">a</strong>')).toEqual([
      span('a', { bold: true }),
    ]);
  });

  it('nests and restores span colors', () => {
    expect(
      htmlToRichText('<span data-color="red"><span data-color="blue">a</span>b</span>'),
    ).toEqual([span('a', { color: 'blue' }), span('b', { color: 'red' })]);
    expect(htmlToRichText('<span data-color="red"><span>a</span>b</span>')).toEqual([
      span('ab', { color: 'red' }),
    ]);
    expect(
      htmlToRichText('<span data-color="red">a<span data-color="blue">b</span>c</span>'),
    ).toEqual([
      span('a', { color: 'red' }),
      span('b', { color: 'blue' }),
      span('c', { color: 'red' }),
    ]);
    expect(htmlToRichText('a</span>b')).toEqual([span('ab')]);
    expect(htmlToRichText('<span data-color="red">a')).toEqual([span('a', { color: 'red' })]);
  });

  it('parses mark highlight colors', () => {
    expect(
      htmlToRichText(
        '<mark class="highlight-pink">p</mark><mark class="highlight-yellow_background">b</mark>',
      ),
    ).toEqual([span('p', { color: 'pink' }), span('b', { color: 'yellow_background' })]);
    expect(htmlToRichText('<mark class="highlight-teal">a</mark>')).toEqual([
      span('a', { color: 'teal' }),
    ]);
    expect(htmlToRichText('<mark class="highlight-teal_background">a</mark>')).toEqual([
      span('a', { color: 'teal_background' }),
    ]);
    expect(htmlToRichText('<mark class="highlight-Default">a</mark>')).toEqual([
      span('a', { color: 'Default' }),
    ]);
  });

  it.each(['highlight-default', 'highlight-default_background', 'highlight-'])(
    'normalizes mark class %s to default',
    (className) => {
      expect(htmlToRichText(`<mark class="${className}">a</mark>`)).toEqual([span('a')]);
    },
  );

  it('decodes class entities once before splitting tokens', () => {
    expect(htmlToRichText('<mark class="highlight-&#112;ink">a</mark>')).toEqual([
      span('a', { color: 'pink' }),
    ]);
    expect(htmlToRichText('<mark class="highlight-a&amp;b">a</mark>')).toEqual([
      span('a', { color: 'a&b' }),
    ]);
    expect(htmlToRichText('<mark class="highlight-a&amp;lt;b">a</mark>')).toEqual([
      span('a', { color: 'a&lt;b' }),
    ]);
  });

  it('splits class on ASCII whitespace and uses the first highlight token', () => {
    expect(
      htmlToRichText('<mark class="note\thighlight-pink\nother\r\fhighlight-blue">a</mark>'),
    ).toEqual([span('a', { color: 'pink' })]);
    expect(htmlToRichText('<mark class="highlight-red highlight-blue">a</mark>')).toEqual([
      span('a', { color: 'red' }),
    ]);
    expect(htmlToRichText('<mark class="highlight- highlight-pink">a</mark>')).toEqual([span('a')]);
  });

  it('keeps non-ASCII whitespace inside a class token', () => {
    expect(htmlToRichText('<mark class="highlight-pink\u00a0highlight-blue">a</mark>')).toEqual([
      span('a', { color: 'pink\u00a0highlight-blue' }),
    ]);
  });

  it('matches the highlight- prefix case-sensitively and keeps suffix case', () => {
    expect(htmlToRichText('<mark class="Highlight-pink">a</mark>')).toEqual([span('a')]);
    expect(htmlToRichText('<mark class="highlight-Pink">a</mark>')).toEqual([
      span('a', { color: 'Pink' }),
    ]);
    expect(
      htmlToRichText('<span data-color="red"><mark class="Highlight-pink">a</mark></span>'),
    ).toEqual([span('a', { color: 'red' })]);
  });

  it('reads mark class with the existing attribute rules', () => {
    expect(htmlToRichText('<mark class="highlight-red" class="highlight-blue">a</mark>')).toEqual([
      span('a', { color: 'red' }),
    ]);
    expect(htmlToRichText('<mark CLASS="highlight-pink">a</mark>')).toEqual([
      span('a', { color: 'pink' }),
    ]);
    expect(htmlToRichText("<mark class='highlight-pink'>a</mark>")).toEqual([
      span('a', { color: 'pink' }),
    ]);
    expect(htmlToRichText('<mark class=highlight-pink>a</mark>')).toEqual([
      span('a', { color: 'pink' }),
    ]);
    expect(htmlToRichText('<mark class=highlight-pink/>a')).toEqual([
      span('a', { color: 'pink/' }),
    ]);
  });

  it.each(['', '   ', 'note'])(
    'leaves the current color unchanged for mark class %j',
    (className) => {
      expect(
        htmlToRichText(`<span data-color="red"><mark class="${className}">a</mark>b</span>`),
      ).toEqual([span('ab', { color: 'red' })]);
    },
  );

  it('leaves the current color unchanged for a mark without class', () => {
    expect(htmlToRichText('<span data-color="red"><mark>a</mark>b</span>')).toEqual([
      span('ab', { color: 'red' }),
    ]);
    expect(htmlToRichText('<mark>a</mark>')).toEqual([span('a')]);
    expect(htmlToRichText('<span data-color="red"><mark class>a</mark>b</span>')).toEqual([
      span('ab', { color: 'red' }),
    ]);
  });

  it('shares one color stack between mark and span', () => {
    expect(
      htmlToRichText('<span data-color="red"><mark class="highlight-blue">a</mark>b</span>'),
    ).toEqual([span('a', { color: 'blue' }), span('b', { color: 'red' })]);
    expect(
      htmlToRichText('<mark class="highlight-pink"><span data-color="blue">a</span>b</mark>'),
    ).toEqual([span('a', { color: 'blue' }), span('b', { color: 'pink' })]);
    expect(
      htmlToRichText(
        '<mark class="highlight-pink"><mark class="highlight-yellow_background">a</mark>b</mark>',
      ),
    ).toEqual([span('a', { color: 'yellow_background' }), span('b', { color: 'pink' })]);
  });

  it('pops one color level on a mismatched mark or span close', () => {
    expect(
      htmlToRichText('<mark class="highlight-pink"><span data-color="blue">a</mark>b</span>'),
    ).toEqual([span('a', { color: 'blue' }), span('b', { color: 'pink' })]);
    expect(
      htmlToRichText('<span data-color="red"><mark class="highlight-pink">a</span>b</mark>'),
    ).toEqual([span('a', { color: 'pink' }), span('b', { color: 'red' })]);
    expect(htmlToRichText('<span data-color="red"><mark>a</span>b</mark>c')).toEqual([
      span('ab', { color: 'red' }),
      span('c'),
    ]);
  });

  it('treats self-closing mark as a no-op', () => {
    expect(htmlToRichText('<mark class="highlight-pink"/>a')).toEqual([span('a')]);
    expect(htmlToRichText('<mark class="highlight-pink" />a')).toEqual([span('a')]);
    expect(htmlToRichText('<span data-color="red"><mark class="highlight-pink"/>a</span>')).toEqual(
      [span('a', { color: 'red' })],
    );
  });

  it('ignores data-color on mark and highlight classes on span', () => {
    expect(htmlToRichText('<mark data-color="red">a</mark>')).toEqual([span('a')]);
    expect(
      htmlToRichText('<span data-color="red"><mark data-color="blue">a</mark></span>'),
    ).toEqual([span('a', { color: 'red' })]);
    expect(htmlToRichText('<span class="highlight-pink">a</span>')).toEqual([span('a')]);
    expect(
      htmlToRichText('<mark class="highlight-pink"><span class="highlight-blue">a</span></mark>'),
    ).toEqual([span('a', { color: 'pink' })]);
  });

  it('ignores stray mark closes and keeps unclosed mark colors', () => {
    expect(htmlToRichText('a</mark>b')).toEqual([span('ab')]);
    expect(htmlToRichText('<mark class="highlight-pink">a')).toEqual([
      span('a', { color: 'pink' }),
    ]);
    expect(
      htmlToRichText('<mark class="highlight-pink">a</mark><mark class="highlight-pink">b</mark>'),
    ).toEqual([span('ab', { color: 'pink' })]);
  });

  it('keeps special characters in a mark color and escapes them on output', () => {
    const spans = htmlToRichText('<mark class="highlight-&lt;x&gt;&amp;&quot;">a</mark>');
    expect(spans).toEqual([span('a', { color: '<x>&"' })]);
    expect(richTextToHtml(spans)).toBe('<span data-color="&lt;x&gt;&amp;&quot;">a</span>');
  });

  it('combines del and mark with other marks, links, and br', () => {
    expect(htmlToRichText('<del><mark class="highlight-pink">a</mark></del>')).toEqual([
      span('a', { strikethrough: true, color: 'pink' }),
    ]);
    expect(richTextToHtml(htmlToRichText('<del><mark class="highlight-pink">a</mark></del>'))).toBe(
      '<span data-color="pink"><s>a</s></span>',
    );
    expect(htmlToRichText('<del><strong>a<br>b</strong></del>')).toEqual([
      span('a\nb', { strikethrough: true, bold: true }),
    ]);
    expect(htmlToRichText('<del><a href="/x">a</a></del>')).toEqual([
      span('a', { strikethrough: true }, '/x'),
    ]);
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
  ])('parses safe link %j exactly', (link) => {
    expect(htmlToRichText(`<a href="${link}">a</a>`)).toEqual([span('a', {}, link)]);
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
  ])('does not return unsafe link %j', (link) => {
    expect(htmlToRichText(`<a href="${link}">a</a>`)).toEqual([span('a')]);
  });

  it('decodes entities in href before validating and keeps safe links', () => {
    expect(htmlToRichText('<a href="/p?a=1&amp;b=2">a</a>')).toEqual([span('a', {}, '/p?a=1&b=2')]);
    expect(htmlToRichText('<a href="javascript&#58;alert(1)">a</a>')).toEqual([span('a')]);
    expect(htmlToRichText('<a href="https://example.com/?a=1&amp;b=2">a</a>')).toEqual([
      span('a', {}, 'https://example.com/?a=1&b=2'),
    ]);
  });

  it('nests and restores links', () => {
    expect(htmlToRichText('<a href="/x"><a href="/y">a</a>b</a>')).toEqual([
      span('a', {}, '/y'),
      span('b', {}, '/x'),
    ]);
    expect(htmlToRichText('<a href="/x"><a href="javascript:alert(1)">a</a>b</a>')).toEqual([
      span('ab', {}, '/x'),
    ]);
    expect(htmlToRichText('<a href="/x"><a>a</a>b</a>')).toEqual([span('ab', {}, '/x')]);
    expect(htmlToRichText('<a href="/x"><a href="">a</a>b</a>')).toEqual([span('ab', {}, '/x')]);
    expect(htmlToRichText('<a href="/x"><a href="   ">a</a>b</a>')).toEqual([span('ab', {}, '/x')]);
    expect(htmlToRichText('<a href="/x"><a href="http://[">a</a>b</a>')).toEqual([
      span('ab', {}, '/x'),
    ]);
    expect(htmlToRichText('<a href="/x">a')).toEqual([span('a', {}, '/x')]);
    expect(htmlToRichText('a</a>b')).toEqual([span('ab')]);
    expect(htmlToRichText('<a data-color="red" href="/x">a</a>')).toEqual([span('a', {}, '/x')]);
  });

  it.each([
    ['&amp;', '&'],
    ['&lt;', '<'],
    ['&gt;', '>'],
    ['&quot;', '"'],
    ['&apos;', "'"],
    ['&nbsp;', '\u00a0'],
  ])('decodes named entity %s', (input, expected) => {
    expect(htmlToRichText(input)).toEqual([span(expected)]);
  });

  it.each([
    '&AMP;',
    '&Amp;',
    '&LT;',
    '&amp',
    '&#65',
    '&amp ;',
    '&unknown;',
    '&#;',
    '&#x;',
    '&#xG;',
  ])('keeps malformed or unknown reference %j literal', (input) => {
    expect(htmlToRichText(input)).toEqual([span(input)]);
  });

  it.each([
    ['&#65;', 'A'],
    ['&#x41;', 'A'],
    ['&#X41;', 'A'],
    ['&#x1f600;', '😀'],
    ['&#00065;', 'A'],
    ['&#13;', '\r'],
    ['&#x10FFFF;', String.fromCodePoint(0x10ffff)],
  ])('decodes numeric reference %s', (input, expected) => {
    expect(htmlToRichText(input)).toEqual([span(expected)]);
  });

  it.each([
    '&#0;',
    '&#x0;',
    '&#xD800;',
    '&#xDFFF;',
    '&#x110000;',
    '&#999999999999999999999999;',
    '&#xFFFFFFFFFFFFFFFF;',
  ])('maps invalid numeric reference %s to U+FFFD', (input) => {
    expect(htmlToRichText(input)).toEqual([span('\ufffd')]);
  });

  it('decodes entities in one pass without re-tokenizing', () => {
    expect(htmlToRichText('&amp;lt;')).toEqual([span('&lt;')]);
    expect(htmlToRichText('&#38;#65;')).toEqual([span('&#65;')]);
    expect(htmlToRichText('&amp;amp;')).toEqual([span('&amp;')]);
    expect(htmlToRichText('&lt;strong&gt;')).toEqual([span('<strong>')]);
    expect(htmlToRichText('&#60;strong&#62;')).toEqual([span('<strong>')]);
  });

  it('decodes entities in href and data-color', () => {
    expect(htmlToRichText('<span data-color="re&#100;">a</span>')).toEqual([
      span('a', { color: 'red' }),
    ]);
    expect(htmlToRichText('<span data-color="&amp;">a</span>')).toEqual([
      span('a', { color: '&' }),
    ]);
    expect(htmlToRichText('<a href="/x?a=1&amp;b=2">a</a>')).toEqual([span('a', {}, '/x?a=1&b=2')]);
  });

  it('keeps literal and malformed ampersands', () => {
    expect(htmlToRichText('a & b')).toEqual([span('a & b')]);
    expect(htmlToRichText('&&amp;')).toEqual([span('&&')]);
  });

  it('preserves whitespace, line endings, NUL, BOM, and controls literally', () => {
    const text = ' \t\r\n\r\u0000\ufeffx';
    expect(htmlToRichText(text)).toEqual([span(text)]);
    expect(htmlToRichText('a\rb')).toEqual([span('a\rb')]);
  });

  it('merges adjacent equal spans and drops empty text', () => {
    expect(htmlToRichText('<strong>a</strong><strong>b</strong>')).toEqual([
      span('ab', { bold: true }),
    ]);
    expect(
      htmlToRichText('<span data-color="red">a</span><span data-color="red">b</span>'),
    ).toEqual([span('ab', { color: 'red' })]);
    expect(htmlToRichText('<a href="/x">a</a><a href="/x">b</a>')).toEqual([span('ab', {}, '/x')]);
    expect(htmlToRichText('<strong></strong>')).toEqual([]);
    expect(htmlToRichText('<!-- -->')).toEqual([]);
  });

  it('returns fresh, deterministic results', () => {
    const input = '<strong>a</strong><em>b</em>';
    const first = htmlToRichText(input);
    const second = htmlToRichText(input);
    expect(first).toEqual(second);
    expect(first).not.toBe(second);
    expect(first[0]).not.toBe(second[0]);
    expect(first[0]?.annotations).not.toBe(second[0]?.annotations);
    Object.assign(first[0] ?? {}, { text: 'changed' });
    Object.assign(first[0]?.annotations ?? {}, { bold: false });
    expect(htmlToRichText(input)).toEqual([span('a', { bold: true }), span('b', { italic: true })]);
  });

  it('round-trips the explicit normalization fixtures', () => {
    expect(roundTrip([span('a', { bold: true }), span('a', { bold: true })])).toEqual([
      span('aa', { bold: true }),
    ]);
    expect(roundTrip([span('a', { color: 'default_background' })])).toEqual([span('a')]);
    expect(roundTrip([span('a', {}, 'javascript:alert(1)')])).toEqual([span('a')]);
  });

  it('round-trips existing serializer fixtures', () => {
    const url = 'https://example.com/?a=1&b=2';
    const paragraph = [
      span('Read '),
      span('the plan', { bold: true }, url),
      span(' & notes', {}, url),
      span('\nToday', { color: 'red_background' }),
    ];
    expect(roundTrip(paragraph)).toEqual(paragraph);

    const everything = span(
      'a',
      { code: true, underline: true, strikethrough: true, italic: true, bold: true, color: 'red' },
      '/p',
    );
    expect(roundTrip([everything])).toEqual([everything]);

    const linked = [
      span('a', {}, '/p'),
      span('b', { bold: true }, '/p'),
      span('c', { italic: true }, '/p'),
    ];
    expect(roundTrip(linked)).toEqual(linked);

    const twoLinks = [span('a', {}, '/p'), span('b', {}, '/q')];
    expect(roundTrip(twoLinks)).toEqual(twoLinks);

    const colored = [span('a', { color: 'red' }), span('b', { color: 'blue' })];
    expect(roundTrip(colored)).toEqual(colored);

    expect(roundTrip([span('&<>\u00a0"\'&lt;')])).toEqual([span('&<>\u00a0"\'&lt;')]);
    const specialLink = '/&<>\u00a0"\'&lt;';
    expect(roundTrip([span('a', {}, specialLink)])).toEqual([span('a', {}, specialLink)]);
    const specialColor = '&<>\u00a0"\'&lt;';
    expect(roundTrip([span('a', { color: specialColor })])).toEqual([
      span('a', { color: specialColor }),
    ]);

    expect(roundTrip([span('a\nb')])).toEqual([span('a\nb')]);
    expect(roundTrip([span('\n\n\r\n\r\r')])).toEqual([span('\n\n\n\n\n')]);
  });

  it('round-trips Notion del and mark forms through the serializer', () => {
    expect(roundTrip(htmlToRichText('<del>a</del>'))).toEqual([span('a', { strikethrough: true })]);
    expect(roundTrip(htmlToRichText('<mark class="highlight-pink">a</mark>'))).toEqual([
      span('a', { color: 'pink' }),
    ]);
    expect(roundTrip(htmlToRichText('<mark class="highlight-default">a</mark>'))).toEqual([
      span('a'),
    ]);
    expect(roundTrip(htmlToRichText('<mark class="highlight-teal">a</mark>'))).toEqual([
      span('a', { color: 'teal' }),
    ]);
    const nested = htmlToRichText(
      '<mark class="highlight-pink"><mark class="highlight-yellow_background">a</mark>b</mark>',
    );
    expect(nested).toEqual([
      span('a', { color: 'yellow_background' }),
      span('b', { color: 'pink' }),
    ]);
    expect(roundTrip(nested)).toEqual(nested);
    expect(roundTrip(htmlToRichText('<del><mark class="highlight-pink">a</mark></del>'))).toEqual([
      span('a', { strikethrough: true, color: 'pink' }),
    ]);
  });

  it('never throws on hostile input and returns only safe data', () => {
    const hostileInputs = [
      '<script>alert(1)</script>',
      '"><img src=x onerror=alert(1)>',
      '" onclick="alert(1)',
      '</a></span><script>alert(1)</script>',
      '&lt;script&gt;',
      '\u0000<\nsvg onload=alert(1)>',
      '<!--',
    ];
    const allowedTags =
      /<a href="[^"<>]*">|<span data-color="[^"<>]*">|<\/(?:a|span)>|<\/?(?:strong|em|s|u|code)>|<br>/g;

    for (const hostile of hostileInputs) {
      const spans = htmlToRichText(hostile);
      expect(spans.every((item) => item.link === null)).toBe(true);
      expect(richTextToHtml(spans).replace(allowedTags, '')).not.toMatch(/[<>]/);
    }
  });

  it('parses 100,000 nested strong tags without stack overflow', () => {
    const html = '<strong>'.repeat(100_000) + 'a' + '</strong>'.repeat(100_000);
    expect(htmlToRichText(html)).toEqual([span('a', { bold: true })]);
  });

  it('parses 100,000 br tags without stack overflow', () => {
    const html = '<br>'.repeat(100_000);
    expect(htmlToRichText(html)).toEqual([span('\n'.repeat(100_000))]);
  });

  it('parses 100,000 nested and unclosed del and mark tags under 2,000 ms', () => {
    const tags = '<del><mark class="highlight-pink">'.repeat(50_000);
    const nested = `${tags}a${'</mark></del>'.repeat(50_000)}`;
    const unclosed = `${tags}a`;
    const started = performance.now();
    expect(htmlToRichText(nested)).toEqual([span('a', { strikethrough: true, color: 'pink' })]);
    expect(htmlToRichText(unclosed)).toEqual([span('a', { strikethrough: true, color: 'pink' })]);
    expect(performance.now() - started).toBeLessThan(2_000);
  });
});

describe('notionInlineHtmlToRichText', () => {
  const TO = '<span class="notion-text-equation-token">';
  const A = (x: string): string => `<annotation>${x}</annotation>`;
  const T = (x: string): string => `${TO}${x}</span>`;
  const s = (
    t: string,
    o: Partial<RichTextAnnotations> = {},
    l: string | null = null,
  ): RichTextSpan => ({
    text: t,
    annotations: {
      bold: false,
      italic: false,
      strikethrough: false,
      underline: false,
      code: false,
      color: 'default',
      ...o,
    },
    link: l,
  });
  const E = (t: string): RichTextSpan[] => [s(t)];

  const workedExampleHtml = `a${T('<span>' + A('x=a\\#b') + '</span><span class="katex-html" aria-hidden="true">x=a#b</span>')}b<style>.katex{color:red}</style>c<br><em>d</em>`;
  const workedExampleExpected: RichTextSpan[] = [
    {
      text: 'a$x=a\\#b$bc\n',
      annotations: {
        bold: false,
        italic: false,
        strikethrough: false,
        underline: false,
        code: false,
        color: 'default',
      },
      link: null,
    },
    {
      text: 'd',
      annotations: {
        bold: false,
        italic: true,
        strikethrough: false,
        underline: false,
        code: false,
        color: 'default',
      },
      link: null,
    },
  ];

  describe('export, worked example, shape, purity and safety of contract', () => {
    it('is a function and converts the worked example to exact span literals', () => {
      expect(typeof notionInlineHtmlToRichText).toBe('function');
      expect(notionInlineHtmlToRichText(workedExampleHtml)).toEqual(workedExampleExpected);
      expect(notionInlineHtmlToRichText(workedExampleHtml)).toEqual([
        s('a$x=a\\#b$bc\n'),
        s('d', { italic: true }),
      ]);
      expect(notionInlineHtmlToRichText('')).toEqual([]);
      const plain = notionInlineHtmlToRichText('plain text');
      expect(plain).toEqual([s('plain text')]);
      expect(Object.keys(plain[0]?.annotations ?? {}).sort()).toEqual([
        'bold',
        'code',
        'color',
        'italic',
        'strikethrough',
        'underline',
      ]);
    });

    it('returns fresh objects and never shares annotations between result spans', () => {
      const input = `<em>a</em><strong>b</strong>${T(A('c'))}`;
      const first = notionInlineHtmlToRichText(input);
      const second = notionInlineHtmlToRichText(input);
      expect(first).toEqual(second);
      expect(first).not.toBe(second);
      expect(first.length).toBe(3);
      for (let i = 0; i < first.length; i += 1) {
        for (let j = 0; j < first.length; j += 1) {
          if (i !== j) {
            expect(first[i]).not.toBe(first[j]);
            expect(first[i]?.annotations).not.toBe(first[j]?.annotations);
          }
        }
        expect(first[i]).not.toBe(second[i]);
        expect(first[i]?.annotations).not.toBe(second[i]?.annotations);
      }
      Object.assign(first[0] ?? {}, { text: 'changed' });
      Object.assign(first[0]?.annotations ?? {}, { bold: true, italic: true });
      expect(notionInlineHtmlToRichText(input)).toEqual([
        s('a', { italic: true }),
        s('b', { bold: true }),
        s('$c$'),
      ]);
    });

    it('never throws on hostile, malformed, lone-surrogate or deeply nested inputs', () => {
      const hostileInputs = [
        '<script>alert(1)</script>',
        '"><img src=x onerror=alert(1)>',
        '" onclick="alert(1)',
        '</a></span><script>alert(1)</script>',
        '&lt;script&gt;',
        '\u0000<\nsvg onload=alert(1)>',
        '<!--',
        '\uD800x\uDC00',
        '\u0000\ufeff',
        '<style',
        '</style',
        TO.slice(0, -1),
        '<annotation',
        TO + A('unclosed'),
      ];
      for (const hostile of hostileInputs) {
        const spans = notionInlineHtmlToRichText(hostile);
        expect(Array.isArray(spans)).toBe(true);
        expect(notionInlineHtmlToRichText(hostile)).toEqual(spans);
      }
      const strongNest = '<strong>'.repeat(100_000) + T(A('k')) + '</strong>'.repeat(100_000);
      expect(notionInlineHtmlToRichText(strongNest)).toEqual([s('$k$', { bold: true })]);
      const spanNest = '<span>'.repeat(100_000) + T(A('k')) + '</span>'.repeat(100_000);
      expect(notionInlineHtmlToRichText(spanNest)).toEqual(E('$k$'));
    });
  });

  describe('baseline parity', () => {
    const HTML_BASELINE_INPUTS: readonly string[] = [
      '',
      'plain text',
      '<br>',
      '<BR/>',
      'a<br>b',
      '<br><br>',
      'a</br>b',
      '<strong>a<br>b</strong>',
      '<a href="/x">a<br>b</a>',
      '<span data-color="red">a<br>b</span>',
      '<strong><a href="/x"><span data-color="red">a<br>b</span></a></strong>',
      '<strong>a</strong>',
      '<em>a</em>',
      '<s>a</s>',
      '<u>a</u>',
      '<code>a</code>',
      '<del>old</del>',
      '<DEL>a</del>',
      '<Del>a</dEl>',
      '<del><del>a</del>b</del>',
      '<del>a</del><del>b</del>',
      '<del><strong>ab</del>c</strong>',
      '<del>a',
      'a</del>b',
      '<del>a</del foo="x">b',
      '<del>a</del/>b',
      '<del class="x" data-color="red">a</del>',
      '<del/>a',
      '<del />a',
      '<del/ >a',
      '<del>a</s>b</del>',
      '<s>a</del>b</s>',
      '<strong><em>a</em></strong>',
      '<strong><strong>a</strong>b</strong>',
      '<strong>a</strong><strong>b</strong>',
      '<strong><em>ab</strong>c</em>',
      '<strong>a<em>b</strong>c</em>',
      '<strong>a',
      'a</strong>b',
      '<strong/>a',
      '<em />a',
      '<s/>a',
      '<u/>a',
      '<code/>a',
      '<span data-color="red"/>a',
      '<a href="/x"/>a',
      '<strong/ >a',
      '<a href=/x/>a</a>',
      '<STRONG>a</strong>',
      '<Strong>a</sTrOnG>',
      '<BR>',
      '<strong>a</strong foo="x">b',
      '<strong>a</strong/>b',
      '<div><p>a</p></div>',
      '<b>i</b><i>u</i>',
      'a<!-- comment -->b',
      'a<!-->b',
      'a<!--->b',
      'a<!-- x --!>b',
      'a<!-- <!-- -->b',
      'a<!-- unclosed',
      'a<!DOCTYPE html>b',
      'a<!bogus>b',
      'a<?xml version="1.0"?>b',
      'a<!unclosed',
      'a < b',
      '1<2',
      '<>',
      '</>',
      '< strong>',
      '<1>',
      '<<strong>x</strong>',
      '<strong',
      '<a href="x',
      '<a href="x>text',
      '</strong',
      '<a href="/x">a</a>',
      "<a href='/x'>a</a>",
      '<a href=/x>a</a>',
      '<a href = "/x" >a</a>',
      '<a href="/x?a=1>2">a</a>',
      '<a HREF="/x">a</a>',
      '<a href="/x" href="/y">a</a>',
      '<span data-color="red" data-color="blue">a</span>',
      '<span DATA-COLOR="red">a</span>',
      '<a href>a</a>',
      '<a href="">a</a>',
      '<a href="   ">a</a>',
      '<a href="http://[">a</a>',
      '<span data-color="red"><span data-color="blue">a</span>b</span>',
      '<span data-color="red"><span>a</span>b</span>',
      '<span data-color="red">a<span data-color="blue">b</span>c</span>',
      'a</span>b',
      '<span data-color="red">a',
      '<mark class="highlight-pink">p</mark><mark class="highlight-yellow_background">b</mark>',
      '<mark class="highlight-&#112;ink">a</mark>',
      '<mark class="highlight-a&amp;lt;b">a</mark>',
      '<mark class="note\thighlight-pink\nother\r\fhighlight-blue">a</mark>',
      '<mark class="highlight-pink\u00a0highlight-blue">a</mark>',
      '<mark class="Highlight-pink">a</mark>',
      '<mark class="highlight-red" class="highlight-blue">a</mark>',
      '<mark CLASS="highlight-pink">a</mark>',
      "<mark class='highlight-pink'>a</mark>",
      '<mark class=highlight-pink>a</mark>',
      '<mark class=highlight-pink/>a',
      '<mark class="highlight-pink"><span data-color="blue">a</span>b</mark>',
      '<mark class="highlight-pink"><span data-color="blue">a</mark>b</span>',
      '<span data-color="red"><mark class="highlight-pink">a</span>b</mark>',
      '<mark data-color="red">a</mark>',
      '<span class="highlight-pink">a</span>',
      '<del><mark class="highlight-pink">a</mark></del>',
      '<del><strong>a<br>b</strong></del>',
      '<del><a href="/x">a</a></del>',
      'javascript:alert(1)',
      '<a href="javascript:alert(1)">a</a>',
      '<a href="data:text/html,a">a</a>',
      '<a href="java\nscript:alert(1)">a</a>',
      '<a href="\u00a0javascript:alert(1)">a</a>',
      '<a href="\ufeffjavascript:alert(1)">a</a>',
      '<a href="mailto:a@b.example">a</a>',
      '<a href="xmpp:a@b.example">a</a>',
      '<a href="//a.example/b">a</a>',
      '<a href=" /p ">a</a>',
      '<a href="/p?a=1&amp;b=2">a</a>',
      '<a href="javascript&#58;alert(1)">a</a>',
      '<a href="/x"><a href="/y">a</a>b</a>',
      '<a href="/x"><a href="javascript:alert(1)">a</a>b</a>',
      '<a href="/x"><a>a</a>b</a>',
      '&amp;',
      '&lt;',
      '&gt;',
      '&quot;',
      '&apos;',
      '&nbsp;',
      '&AMP;',
      '&amp',
      '&#65',
      '&amp ;',
      '&unknown;',
      '&#xG;',
      '&#65;',
      '&#x41;',
      '&#X41;',
      '&#x1f600;',
      '&#13;',
      '&#x10FFFF;',
      '&#0;',
      '&#xD800;',
      '&#x110000;',
      '&#999999999999999999999999;',
      '&amp;lt;',
      '&#38;#65;',
      '&lt;strong&gt;',
      '<span data-color="re&#100;">a</span>',
      '<span data-color="&amp;">a</span>',
      'a & b',
      '&&amp;',
      ' \t\r\n\r\u0000\ufeffx',
      '<strong>a</strong><strong>b</strong>',
      '<strong></strong>',
      '"><img src=x onerror=alert(1)>',
      '\u0000<\nsvg onload=alert(1)>',
      '<style/>a',
      '<script/>b',
      '<title/>c',
      '<textarea/>d',
    ];

    it('matches htmlToRichText on curated non-special existing test inputs', () => {
      expect(HTML_BASELINE_INPUTS.length).toBeGreaterThanOrEqual(100);
      for (const input of HTML_BASELINE_INPUTS) {
        expect(notionInlineHtmlToRichText(input), input).toEqual(htmlToRichText(input));
      }
    });

    it('matches htmlToRichText on 10,000 fixed-seed PRNG strings', () => {
      let state = 0x144c0ffe;
      const nextUint = (): number => {
        state = (state + 0x6d2b79f5) >>> 0;
        let t = state;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return (t ^ (t >>> 14)) >>> 0;
      };
      const fragments: readonly string[] = [
        '<span>',
        '<span data-color="red">',
        '</span>',
        '<mark class="highlight-blue">',
        '</mark>',
        '<strong>',
        '</strong>',
        '<em>',
        '</em>',
        '<del>',
        '</del>',
        '<code>',
        '</code>',
        '<a href="/x">',
        '<a href="javascript:1">',
        '</a>',
        '<u>',
        '</u>',
        '<s>',
        '</s>',
        '<br>',
        '<br/>',
        '</br>',
        '<div>',
        '</div>',
        '<figure>',
        '</figure>',
        '<annotation>',
        '</annotation>',
        '<img src="x">',
        '<style/>',
        '<script/>',
        '<title/>',
        '<textarea/>',
        '<span class="notion-text-equation-token"/>',
        '&amp;',
        '&lt;',
        '&gt;',
        '&quot;',
        '&apos;',
        '&nbsp;',
        '&#65;',
        '&#x41;',
        '&#0;',
        '&bogus;',
        '&#x;',
        '&amp',
        '&',
        'alpha',
        'beta',
        'x',
        '0',
        ' ',
        '\t',
        '\n',
        '\r',
        '\f',
        '=',
        '#',
        '\\',
        '$',
        '<',
        '<>',
        '</>',
        '<<',
        '< ',
        '<1',
        '</ ',
      ];
      for (let index = 0; index < 10_000; index += 1) {
        const length = nextUint() % 40;
        let input = '';
        for (let part = 0; part < length; part += 1) {
          input += fragments[nextUint() % fragments.length];
        }
        expect(notionInlineHtmlToRichText(input), `${index}: ${JSON.stringify(input)}`).toEqual(
          htmlToRichText(input),
        );
      }
    });
  });

  describe('raw skip', () => {
    it.each([
      ['a<style>x</style>b', 'ab'],
      ['a<SCRIPT>x</SCRIPT>b', 'ab'],
      ['a<style>x</stylex>y</style>b', 'ab'],
      ['a<style>open', 'a'],
      ['a<style/>b', 'ab'],
    ] as const)('skips raw text for %j', (input, text) => {
      expect(notionInlineHtmlToRichText(input)).toEqual(E(text));
    });

    it('handles entities split by raw skip, outer marks and empty input', () => {
      expect(notionInlineHtmlToRichText('&am<style>x</style>p;')).toEqual(E('&amp;'));
      expect(notionInlineHtmlToRichText('<strong>a<style>x</style>b</strong>')).toEqual([
        s('ab', { bold: true }),
      ]);
      expect(notionInlineHtmlToRichText('')).toEqual([]);
    });

    it.each(['style', 'script', 'title', 'textarea'])(
      'skips %s case-insensitively with ws or slash close delimiters',
      (name: string) => {
        expect(notionInlineHtmlToRichText(`a<${name}>x</${name}>b`)).toEqual(E('ab'));
        expect(
          notionInlineHtmlToRichText(`a<${name.toUpperCase()}>x</${name.toUpperCase()}>b`),
        ).toEqual(E('ab'));
        expect(notionInlineHtmlToRichText(`a<${name}>x</${name}\n>b`)).toEqual(E('ab'));
        expect(notionInlineHtmlToRichText(`a<${name}>x</${name}/>b`)).toEqual(E('ab'));
        expect(notionInlineHtmlToRichText(`a<${name}>x</${name}`)).toEqual(E('a'));
        expect(notionInlineHtmlToRichText(`a<${name}>x</${name}X>b`)).toEqual(E('a'));
      },
    );

    it('treats NBSP after close name as non-delimiter and jumps to next > after matched close', () => {
      expect(notionInlineHtmlToRichText('a<style>x</style\u00a0>b')).toEqual(E('a'));
      expect(notionInlineHtmlToRichText('a<style>x</style\u00a0>y</style>b')).toEqual(E('ab'));
      expect(notionInlineHtmlToRichText('a<style>x</style bar="1">y</style>b')).toEqual(E('ayb'));
    });

    it('touches no mark, color or link stacks while skipping raw bodies', () => {
      expect(
        notionInlineHtmlToRichText(
          '<span data-color="blue">a<style></span><strong><mark class="highlight-red"></style>b</span>c',
        ),
      ).toEqual([s('ab', { color: 'blue' }), s('c')]);
      expect(
        notionInlineHtmlToRichText(
          '<a href="https://example.com">x<script>href="javascript:1"</script>y</a>',
        ),
      ).toEqual([s('xy', {}, 'https://example.com')]);
    });
  });

  describe('token tag', () => {
    it('matches exact case-sensitive notion-text-equation-token class on non-self-closing span', () => {
      expect(notionInlineHtmlToRichText(T(A('k')))).toEqual(E('$k$'));
      expect(
        notionInlineHtmlToRichText(
          '<span class="b notion-text-equation-token">' + A('k') + '</span>',
        ),
      ).toEqual(E('$k$'));
      expect(
        notionInlineHtmlToRichText(
          '<span class="xnotion-text-equation-token">' + A('k') + '</span>',
        ),
      ).toEqual(E('k'));
      expect(
        notionInlineHtmlToRichText(
          '<span class="Notion-Text-Equation-Token">' + A('k') + '</span>',
        ),
      ).toEqual(E('k'));
      expect(
        notionInlineHtmlToRichText('<span class="notion-text-equation-token"/>' + A('k')),
      ).toEqual(E('k'));
      expect(
        notionInlineHtmlToRichText('<figure class="equation">' + A('k') + '</figure>'),
      ).toEqual(E('k'));
    });

    it('follows attribute and ASCII whitespace decoding rules', () => {
      expect(
        notionInlineHtmlToRichText(
          '<span CLASS="notion-text-equation-token">' + A('k') + '</span>',
        ),
      ).toEqual(E('$k$'));
      expect(
        notionInlineHtmlToRichText(
          '<span class="b" class="notion-text-equation-token">' + A('k') + '</span>',
        ),
      ).toEqual(E('k'));
      expect(
        notionInlineHtmlToRichText(
          '<span class="notion-text-equation-token" class="b">' + A('k') + '</span>',
        ),
      ).toEqual(E('$k$'));
      expect(
        notionInlineHtmlToRichText('<span class=notion-text-equation-token>' + A('k') + '</span>'),
      ).toEqual(E('$k$'));
      expect(
        notionInlineHtmlToRichText('<span class=notion-text-equation-token/>' + A('k')),
      ).toEqual(E('k'));
      expect(
        notionInlineHtmlToRichText(
          '<span class="notion-text-equation&#45;token">' + A('k') + '</span>',
        ),
      ).toEqual(E('$k$'));
      expect(
        notionInlineHtmlToRichText(
          '<span class="notion-text-equation-token\u00a0">' + A('k') + '</span>',
        ),
      ).toEqual(E('k'));
      expect(
        notionInlineHtmlToRichText(
          '<span class="notion-text-equation&amp;token">' + A('k') + '</span>',
        ),
      ).toEqual(E('k'));
      expect(
        notionInlineHtmlToRichText(
          '<span class="a\tnotion-text-equation-token\nb\f\r">' + A('k') + '</span>',
        ),
      ).toEqual(E('$k$'));
      expect(
        notionInlineHtmlToRichText(
          '<span class="notion-text-equation-token"/ >' + A('k') + '</span>',
        ),
      ).toEqual(E('$k$'));
      expect(
        notionInlineHtmlToRichText('<div class="notion-text-equation-token">' + A('k') + '</div>'),
      ).toEqual(E('k'));
      expect(
        notionInlineHtmlToRichText(
          '<mark class="notion-text-equation-token">' + A('k') + '</mark>',
        ),
      ).toEqual(E('k'));
    });
  });

  describe('bounds', () => {
    it('walks span depth, skips raw bodies and self-closing spans, and stops on unclosed tokens', () => {
      expect(notionInlineHtmlToRichText('x' + T('<span>' + A('z') + '</span>mid') + 'y')).toEqual(
        E('x$z$y'),
      );
      expect(notionInlineHtmlToRichText(T('<style></span></style>' + A('ok')))).toEqual(E('$ok$'));
      expect(notionInlineHtmlToRichText('a' + TO + '<span>b')).toEqual(E('a'));
      expect(notionInlineHtmlToRichText(T('<span/>' + A('s')))).toEqual(E('$s$'));
      expect(notionInlineHtmlToRichText('a' + TO + A('k') + 'tail')).toEqual(E('a'));
    });

    it('handles comments, non-span tags, inner spans and nested tokens inside bounds', () => {
      expect(notionInlineHtmlToRichText(T('<!-- </span> -->' + A('c')))).toEqual(E('$c$'));
      expect(notionInlineHtmlToRichText(T('<div>' + A('k') + '</div>'))).toEqual(E('$k$'));
      expect(notionInlineHtmlToRichText(T('<span data-color="red">' + A('k') + '</span>'))).toEqual(
        E('$k$'),
      );
      expect(notionInlineHtmlToRichText(T(A('first') + T(A('second'))))).toEqual(E('$first$'));
      expect(notionInlineHtmlToRichText('a' + TO + A('k') + '</span' + 'b')).toEqual(E('a'));
    });
  });

  describe('TeX extraction and cleanup', () => {
    it('matches all TeX examples from the specification', () => {
      expect(notionInlineHtmlToRichText(T(A(' a\nc ')))).toEqual(E('$a c$'));
      expect(notionInlineHtmlToRichText(T(A('a &amp;lt; b')))).toEqual(E('$a &lt; b$'));
      expect(
        notionInlineHtmlToRichText('x' + T('<annotation/><annotation>y</annotation>') + 'z'),
      ).toEqual(E('xz'));
      expect(notionInlineHtmlToRichText('x' + T('') + 'y')).toEqual(E('xy'));
      expect(notionInlineHtmlToRichText('x' + T('<annotation>x &amp; y') + 'z')).toEqual(
        E('x$x & y$z'),
      );
      expect(
        notionInlineHtmlToRichText('x' + T('<style>' + A('bad') + '</style>' + A('ok')) + 'y'),
      ).toEqual(E('x$ok$y'));
      expect(notionInlineHtmlToRichText(T(A('h(x)\\')))).toEqual(E('$h(x)$'));
    });

    it('handles annotation case, close boundaries, inner tags, encoding and decoys', () => {
      expect(notionInlineHtmlToRichText(T('<ANNOTATION>k</ANNOTATION>'))).toEqual(E('$k$'));
      expect(notionInlineHtmlToRichText(T('<annotation>x</ANNOTATION>'))).toEqual(E('$x$'));
      expect(notionInlineHtmlToRichText(T('<annotation>x</annotation foo="bar">y'))).toEqual(
        E('$x$'),
      );
      expect(notionInlineHtmlToRichText(T(A('a<b>c</b>d')))).toEqual(E('$a<b>c</b>d$'));
      expect(notionInlineHtmlToRichText(T(A('a<br>b')))).toEqual(E('$a<br>b$'));
      expect(
        notionInlineHtmlToRichText(T('<annotation encoding="text/plain">k</annotation>')),
      ).toEqual(E('$k$'));
      expect(
        notionInlineHtmlToRichText(
          T(
            '<!-- ' +
              A('comment') +
              ' --><title>' +
              A('t') +
              '</title><textarea>' +
              A('ta') +
              '</textarea><script>' +
              A('s') +
              '</script>' +
              A('ok'),
          ),
        ),
      ).toEqual(E('$ok$'));
      expect(
        notionInlineHtmlToRichText(
          T('<annotation> \n </annotation><annotation>later</annotation>'),
        ),
      ).toEqual([]);
      expect(notionInlineHtmlToRichText('x' + T('<annotation>\\</annotation>') + 'z')).toEqual(
        E('xz'),
      );
    });

    it('applies the exact TASK.md trim regex including leading single backslash', () => {
      expect(notionInlineHtmlToRichText(T(A('\\alpha')))).toEqual(E('$alpha$'));
    });
  });

  describe('state, safety and roundtrip', () => {
    it('inherits outer marks, color and safe link, merges neighbors and handles br', () => {
      expect(
        notionInlineHtmlToRichText(
          '<strong><span data-color="blue"><a href="https://example.com">' +
            T(A('k')) +
            '</a></span></strong>',
        ),
      ).toEqual([s('$k$', { bold: true, color: 'blue' }, 'https://example.com')]);
      expect(notionInlineHtmlToRichText('<strong>pre ' + T(A('k')) + ' post</strong>')).toEqual([
        s('pre $k$ post', { bold: true }),
      ]);
      expect(
        notionInlineHtmlToRichText('<a href="javascript:alert(1)">' + T(A('k')) + '</a>'),
      ).toEqual(E('$k$'));
      expect(notionInlineHtmlToRichText('a<br>' + T(A('x')))).toEqual(E('a\n$x$'));
      expect(notionInlineHtmlToRichText(T('<br>' + A('x')))).toEqual(E('$x$'));
      expect(notionInlineHtmlToRichText('a<br>')).toEqual(E('a\n'));
      expect(notionInlineHtmlToRichText('a<br><span>x</span>' + T(A('y')))).toEqual(E('a\nx$y$'));
      expect(notionInlineHtmlToRichText(T('<br><style></style>' + A('q')))).toEqual(E('$q$'));
      expect(notionInlineHtmlToRichText(T('<br><br>' + A('x')))).toEqual(E('$x$'));
      expect(notionInlineHtmlToRichText(T(A('a<br>b')))).toEqual(E('$a<br>b$'));
      expect(notionInlineHtmlToRichText('<strong>a<br>' + T(A('x')) + '</strong>')).toEqual([
        s('a\n$x$', { bold: true }),
      ]);
      expect(notionInlineHtmlToRichText('a<br><' + T(A('x')))).toEqual(E('a\n<$x$'));
      expect(notionInlineHtmlToRichText('a<br><!--c-->' + T(A('x')))).toEqual(E('a\n$x$'));
      expect(notionInlineHtmlToRichText('a<br><!doctype html>' + T(A('x')))).toEqual(E('a\n$x$'));
      expect(notionInlineHtmlToRichText('<em>b</em>' + T(A('a')) + '<code>c</code>')).toEqual([
        s('b', { italic: true }),
        s('$a$'),
        s('c', { code: true }),
      ]);
      expect(
        notionInlineHtmlToRichText('<strong>a<style>bad</style>' + T(A('k')) + 'b</strong>'),
      ).toEqual([s('a$k$b', { bold: true })]);
      expect(
        notionInlineHtmlToRichText(
          '<span class="notion-text-equation-token" data-color="red">' + A('k') + '</span>',
        ),
      ).toEqual(E('$k$'));
    });

    it('appends TeX directly as text without re-parsing HTML or double-decoding entities', () => {
      const injected = notionInlineHtmlToRichText(T(A('&lt;img src=x&gt;')));
      expect(injected).toEqual(E('$<img src=x>$'));
      expect(richTextToHtml(injected)).toBe('$&lt;img src=x&gt;$');
      const scriptTex = notionInlineHtmlToRichText(T(A('&lt;script&gt;x&lt;/script&gt;')));
      expect(scriptTex).toEqual(E('$<script>x</script>$'));
      expect(richTextToHtml(scriptTex)).toBe('$&lt;script&gt;x&lt;/script&gt;$');
    });

    it('round-trips worked-example and blue/bold/link outputs through richTextToHtml and htmlToRichText', () => {
      const worked = notionInlineHtmlToRichText(workedExampleHtml);
      expect(htmlToRichText(richTextToHtml(worked))).toEqual(worked);
      const blueBoldLink = notionInlineHtmlToRichText(
        '<strong><span data-color="blue"><a href="https://example.com">' +
          T(A('k')) +
          '</a></span></strong>',
      );
      expect(htmlToRichText(richTextToHtml(blueBoldLink))).toEqual(blueBoldLink);
    });
  });

  describe('speed', () => {
    const assertSpeed = (input: string, expected: RichTextSpan[]): void => {
      expect(notionInlineHtmlToRichText(input)).toEqual(expected);
      for (let run = 0; run < 3; run += 1) {
        const started = performance.now();
        const result = notionInlineHtmlToRichText(input);
        const elapsed = performance.now() - started;
        expect(elapsed).toBeLessThan(2_000);
        expect(result).toEqual(expected);
      }
    };

    it('parses 50,000 nested spans around text under 2,000 ms per timed run', () => {
      assertSpeed('<span>'.repeat(50_000) + 'x' + '</span>'.repeat(50_000), E('x'));
    });

    it('skips 50,000 style blocks under 2,000 ms per timed run', () => {
      assertSpeed('<style>a{b:c}</style>'.repeat(50_000), []);
    });

    it('skips an unclosed style hiding 50,000 decoy closes and annotations under 2,000 ms', () => {
      assertSpeed('a<style>' + '</span><annotation>bad</annotation>'.repeat(50_000), E('a'));
    });

    it('converts 50,000 equation tokens under 2,000 ms per timed run', () => {
      assertSpeed((TO + A('x') + '</span>').repeat(50_000), E('$x$'.repeat(50_000)));
    });
  });
});
