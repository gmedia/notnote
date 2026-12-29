// @vitest-environment jsdom
import type { Editor, JSONContent } from '@tiptap/core';
import { afterEach, describe, expect, it } from 'vitest';
import { normalizePastedHtml } from '../../src/editor/html-paste.js';
import {
  build,
  callout,
  code,
  color,
  doc,
  h,
  image,
  li,
  link,
  ol,
  p,
  row,
  table,
  task,
  tasks,
  td,
  text,
  th,
  toggle,
  ul,
} from './documents.js';
import { closePages, openPage, pageOf } from './yjs-pages.js';

afterEach(closePages);

const URL = 'https://example.com/a';

/** Without the empty paragraph that the editor keeps at the end. */
function contentOf(editor: Editor): unknown {
  const { content = [] } = editor.getJSON();
  const last = content.at(-1);
  return last?.type === 'paragraph' && last.content === undefined ? content.slice(0, -1) : content;
}

const expected = (...content: JSONContent[]): unknown => build(doc(...content)).toJSON().content;

function pasteHtml(html: string, ...content: JSONContent[]): void {
  const editor = openPage(pageOf(doc(p())));
  editor.view.pasteHTML(html);
  expect(contentOf(editor)).toEqual(expected(...content));
}

function clipboard(data: Record<string, string>): Event {
  const event = new Event('paste', { bubbles: true, cancelable: true });
  const types = Object.keys(data);
  const clipboardData = {
    getData: (type: string) => data[type] ?? '',
    types,
    files: [],
    items: [],
  };
  Object.defineProperty(event, 'clipboardData', { value: clipboardData });
  return event;
}

function paste(editor: Editor, data: Record<string, string>): void {
  editor.view.dom.dispatchEvent(clipboard(data));
}

describe('pasted HTML', () => {
  it('keeps the structure of a page from Notion', () => {
    pasteHtml(
      `<meta charset='utf-8'><!-- notionvc: 1-2 --><h1>Plan</h1>
<p>Read <strong>this</strong> and <a href="${URL}">that</a></p>
<ul>
<li>a
<ul>
<li>b</li>
</ul>
</li>
<li>[ ] open</li>
<li>[x] done</li>
</ul>
<ol>
<li>one</li>
</ol>
<aside>
🔥 Careful

</aside>
<pre><code class="language-JavaScript">let a;
  let b;
</code></pre>
<table><thead><tr><th>A</th><th>B</th></tr></thead><tbody><tr><td>1</td><td></td></tr></tbody></table>`,
      h(1, 'Plan'),
      p('Read ', text('this', 'bold'), ' and ', text('that', link(URL))),
      ul(li(p('a'), ul(li(p('b'))))),
      tasks(task(false, p('open')), task(true, p('done'))),
      ol(li(p('one'))),
      callout('🔥', p('Careful')),
      code('javascript', 'let a;\n  let b;'),
      table(row(th(p('A')), th(p('B'))), row(td(p('1')), td(p()))),
    );
  });

  it('keeps the structure of an HTML export of Notion', () => {
    pasteHtml(
      `<ul class="to-do-list"><li><div class="checkbox checkbox-on"></div><span class="to-do-children-checked">done</span><div class="indented"><p>more</p></div></li></ul>
<ul class="toggle"><li><details open=""><summary>Title</summary><p>body</p><ul class="toggle"><li><details><summary>Inner</summary><p>deep</p></details></li></ul></details></li></ul>
<figure class="block-color-gray_background callout" style="display:flex"><div style="font-size:1.5em"><span class="icon">📌</span></div><div style="width:100%"><p>Note</p></div></figure>
<p><mark class="highlight-red">red</mark> <mark class="highlight-blue_background">blue</mark></p>`,
      tasks(task(true, p('done'), p('more'))),
      toggle(p('Title'), p('body'), toggle(p('Inner'), p('deep'))),
      callout('📌', p('Note')),
      p(text('red', color('red')), ' ', text('blue', color('blue_background'))),
    );
  });

  it('reads tasks and code of GitHub', () => {
    pasteHtml(
      `<ul class="contains-task-list"><li class="task-list-item"><input type="checkbox" class="task-list-item-checkbox" checked> a</li><li class="task-list-item"><p><input type="checkbox"> b</p></li></ul>
<div class="highlight highlight-source-ts"><pre><span class="pl-k">let</span> a<br>b</pre></div>`,
      tasks(task(true, p('a')), task(false, p('b'))),
      code('typescript', 'let a\nb'),
    );
  });

  it('repairs what Google Docs writes', () => {
    pasteHtml(
      '<b style="font-weight:normal;" id="docs-internal-guid-1"><p>plain</p><ul><li>a</li><ul><li>b</li></ul></ul></b>',
      p('plain'),
      ul(li(p('a'), ul(li(p('b'))))),
    );
  });

  it('keeps images with an address of the web, and leaves scripts and other links out', () => {
    pasteHtml(
      `<p>a</p><img src="${URL}.png" alt="cat"><img src="data:image/png;base64,AA=="><script>x</script><style>p{}</style><p><a href="javascript:alert(1)">b</a></p>`,
      p('a'),
      image(`${URL}.png`, 'cat'),
      p('b'),
    );
  });

  it('leaves an `aside` of another page as text', () => {
    pasteHtml('<aside><p>side</p></aside><p>main</p>', p('side'), p('main'));
  });

  it('does not touch what the editor copied itself', () => {
    const html = '<ul data-pm-slice="0 0 []"><li>[ ] a</li></ul>';
    expect(normalizePastedHtml(html)).toBe(html);
  });

  it('gives back the same blocks after copy and paste', () => {
    const blocks = [
      toggle(p('a'), p('b')),
      callout('🔥', p('c')),
      tasks(task(true, p('d'), tasks(task(false, p('e'))))),
      code('rust', 'fn a() {}\n\n  b'),
      table(row(th(p('A'))), row(td(p('1')))),
      p(text('f', color('red'), 'bold'), text('g', link(URL))),
    ];
    const source = openPage(pageOf(doc(...blocks)));
    const { dom } = source.view.serializeForClipboard(
      source.state.doc.slice(0, source.state.doc.content.size),
    );
    const target = openPage(pageOf(doc(p())));
    target.view.pasteHTML(dom.innerHTML);
    expect(contentOf(target)).toEqual(expected(...blocks));
  });
});

describe('pasted text', () => {
  it('is read as Markdown when it looks like it', () => {
    const editor = openPage(pageOf(doc(p())));
    paste(editor, { 'text/plain': '# Title\n\n- [x] done\n\ntext **bold**' });
    expect(contentOf(editor)).toEqual(
      expected(h(1, 'Title'), tasks(task(true, p('done'))), p('text ', text('bold', 'bold'))),
    );
  });

  it('joins the text at the cursor', () => {
    const editor = openPage(pageOf(doc(p('ab'))));
    editor.commands.setTextSelection(2);
    paste(editor, { 'text/plain': 'x **y**' });
    expect(contentOf(editor)).toEqual(expected(p('ax ', text('y', 'bold'), 'b')));
  });

  it('stays code in a code block', () => {
    const editor = openPage(pageOf(doc(code(null, 'x'))));
    editor.commands.setTextSelection(2);
    paste(editor, { 'text/plain': '# a\n- b' });
    expect(editor.state.doc.child(0).textContent).toBe('x# a\n- b');
  });

  it('is code when it comes from a code editor, unless that has Markdown open', () => {
    const data = { 'text/html': '<div>x</div>', 'text/plain': '# a\n- b' };
    const python = openPage(pageOf(doc(p())));
    paste(python, { ...data, 'vscode-editor-data': '{"mode":"python"}' });
    expect(contentOf(python)).toEqual(expected(code('python', '# a\n- b')));
    const markdown = openPage(pageOf(doc(p())));
    paste(markdown, { ...data, 'vscode-editor-data': '{"mode":"markdown"}' });
    expect(contentOf(markdown)).toEqual(expected(h(1, 'a'), ul(li(p('b')))));
  });

  it('changes nothing in a page that is read-only', () => {
    const editor = openPage(pageOf(doc(p('a'))), false);
    paste(editor, { 'text/plain': '# b' });
    expect(editor.state.doc.textContent).toBe('a');
  });
});
