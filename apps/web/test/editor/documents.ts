import type { JSONContent } from '@tiptap/core';
import type { Node as ProseMirrorNode } from '@tiptap/pm/model';
import { documentSchema } from '../../src/editor/schema.js';

type Content = string | JSONContent;

const inline = (content: Content): JSONContent =>
  typeof content === 'string' ? { type: 'text', text: content } : content;

const node =
  (type: string, attrs?: Record<string, unknown>) =>
  (...content: readonly JSONContent[]): JSONContent => ({
    type,
    ...(attrs === undefined ? {} : { attrs }),
    ...(content.length === 0 ? {} : { content: [...content] }),
  });

export const p = (...content: readonly Content[]): JSONContent =>
  node('paragraph')(...content.map(inline));
export const h = (level: number, text: string): JSONContent =>
  node('heading', { level })(inline(text));
export const text = (value: string, ...marks: readonly (string | JSONContent)[]): JSONContent => ({
  type: 'text',
  text: value,
  marks: marks.map((mark) =>
    typeof mark === 'string' ? { type: mark } : { ...mark, type: mark.type ?? '' },
  ),
});
export const link = (href: string): JSONContent => ({ type: 'link', attrs: { href } });
export const color = (name: string): JSONContent => ({ type: 'color', attrs: { color: name } });
export const li = node('listItem');
export const ul = node('bulletList');
export const ol = node('orderedList');
export const tasks = node('taskList');
export const task = (checked: boolean, ...content: readonly JSONContent[]): JSONContent =>
  node('taskItem', { checked })(...content);
export const toggle = node('toggle');
export const callout = (icon: string, ...content: readonly JSONContent[]): JSONContent =>
  node('callout', { icon })(...content);
export const quote = node('blockquote');
export const code = (language: string | null, value: string): JSONContent =>
  node('codeBlock', { language })(...(value === '' ? [] : [inline(value)]));
export const hr = node('horizontalRule')();
export const br = node('hardBreak')();
export const image = (src: string, alt: string | null = null): JSONContent =>
  node('image', { src, alt })();
export const table = node('table');
export const row = node('tableRow');
export const th = (...content: readonly JSONContent[]): JSONContent =>
  node('tableHeader')(...content);
export const td = (...content: readonly JSONContent[]): JSONContent =>
  node('tableCell')(...content);
export const doc = (...content: readonly JSONContent[]): JSONContent => node('doc')(...content);
export const other = node;

/** Reads JSON with the schema of the editor and checks that it is valid. */
export function build(json: JSONContent): ProseMirrorNode {
  const result = documentSchema().nodeFromJSON(json);
  result.check();
  return result;
}

/** One line for each block, indented by its depth. Easier to compare than JSON. */
export function outline(root: ProseMirrorNode): string[] {
  const lines: string[] = [];
  const visit = (parent: ProseMirrorNode, depth: number): void => {
    parent.forEach((child) => {
      const label = child.isTextblock ? ` ${child.textContent}` : '';
      lines.push(`${'  '.repeat(depth)}${child.type.name}${label}`.trimEnd());
      if (!child.isTextblock) visit(child, depth + 1);
    });
  };
  visit(root, 0);
  return lines;
}

/** A page with every node and every mark, also the planned ones. */
export const FULL_DOCUMENT = doc(
  h(1, 'Title'),
  p(
    text('bold', 'bold'),
    text('italic', 'italic'),
    text('underline', 'underline'),
    text('strike', 'strike'),
    text('code', 'code'),
    text('link', link('https://example.com/')),
    text('red', color('red')),
    text('blue', color('blue_background'), 'bold'),
    br,
    'next line',
  ),
  ul(li(p('a'), ol(li(p('b'))))),
  tasks(task(true, p('done'), tasks(task(false, p('open'))))),
  toggle(p('More'), p('hidden')),
  callout('🔥', p('Careful'), p('really')),
  quote(p('quote')),
  code('typescript', 'let a = 1;\nlet b = 2;'),
  hr,
  image('https://example.com/cat.png', 'A cat'),
  table(row(th(p('A')), th(p('B'))), row(td(p('1')), td(p('2')))),
  other('bookmark', { url: 'https://example.com/', title: 'Example', description: 'Text' })(),
  other('file', { url: 'https://example.com/a.pdf', name: 'a.pdf' })(),
  p('Hi ', other('mention', { id: '1', kind: 'user', label: '@Bob' })(), '!'),
  other('columns')(other('column')(p('left')), other('column')(p('right'))),
  other('syncedBlock', { sourceId: 'x' })(p('synced')),
  other('childPage', { pageId: 'y', title: 'Child' })(),
  other('tableOfContents')(),
  other('breadcrumb')(),
  other('equation', { expression: 'E = mc^2' })(),
  other('video', { src: 'https://example.com/a.mp4', caption: 'Tour' })(),
  other('audio', { src: 'https://example.com/a.mp3', caption: 'Talk' })(),
  other('pdf', { src: 'https://example.com/b.pdf', name: 'b.pdf' })(),
  p('end'),
);
