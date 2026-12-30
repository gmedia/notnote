import { Editor } from '@tiptap/core';
import type { JSONContent } from '@tiptap/core';
import { blocksToHtml, blocksToMarkdown, documentToBlocks, webUrl } from '@notnote/editor';
import type { MarkdownBlock } from '@notnote/editor';
import type { RichTextSpan } from '@notnote/shared';
import * as Y from 'yjs';
import { downloadFileName } from './csv-export.js';
import { readableContent } from './editor/readable-content.js';
import { documentSchema } from './editor/schema.js';
import { markNameOf } from './editor/schema-guard.js';
import { pageDisplayTitle } from './tree-model.js';

export type PageExportFormat = 'markdown' | 'html';

/** The editor of the page, or its content when a newer version wrote it and it has no editor. */
export type PageExportSource = Editor | Y.XmlFragment;

export interface PageFile {
  readonly name: string;
  readonly mediaType: string;
  readonly content: string;
  /** How many parts of each type the file does not have completely. */
  readonly incomplete: ReadonlyMap<string, number>;
}

type Counts = Map<string, number>;

const DEFAULT_FILE_NAME = 'page';

export const FORMAT_LABELS: Readonly<Record<PageExportFormat, string>> = {
  markdown: 'Markdown',
  html: 'HTML',
};

function addCount(counts: Counts, type: string, count = 1): void {
  counts.set(type, (counts.get(type) ?? 0) + count);
}

/** Gives the placeholders of unknown content their own names, so that the status can name them. */
function withStoredNames({ type, attrs, content, ...rest }: JSONContent): JSONContent {
  const isPlaceholder = type === 'unknownBlock' || type === 'unknownInline';
  const name = isPlaceholder ? String(attrs?.['name']) : type;
  return {
    ...rest,
    ...(name === undefined ? {} : { type: name }),
    ...(attrs === undefined ? {} : { attrs }),
    ...(content === undefined ? {} : { content: content.map(withStoredNames) }),
  };
}

/** `readableContent` leaves out the marks that the schema does not know. */
function countUnknownMarks(parent: Y.XmlFragment, counts: Counts): void {
  const { marks } = documentSchema();
  for (const child of parent.toArray()) {
    if (child instanceof Y.XmlElement) countUnknownMarks(child, counts);
    if (!(child instanceof Y.XmlText)) continue;
    const parts: readonly { attributes?: Record<string, unknown> }[] = child.toDelta();
    for (const { attributes = {} } of parts) {
      for (const name of Object.keys(attributes).map(markNameOf)) {
        if (marks[name] === undefined) addCount(counts, name);
      }
    }
  }
}

/** What the writers of `@notnote/editor` leave out of a text without counting it. */
function lostFormats(
  { annotations, link }: RichTextSpan,
  format: PageExportFormat,
): Map<string, string> {
  const lost = new Map<string, string>();
  if (format === 'html') {
    if (link !== null && webUrl(link) === null) lost.set('link', link);
    return lost;
  }
  if (annotations.underline) lost.set('underline', '');
  if (annotations.color !== 'default') lost.set('color', annotations.color);
  return lost;
}

/** Neighboring text with the same format counts once. */
function countLostFormats(
  blocks: readonly MarkdownBlock[],
  format: PageExportFormat,
  counts: Counts,
): void {
  for (const { text = [], cells = [], children = [] } of blocks) {
    for (const spans of [text, ...cells]) {
      let previous: ReadonlyMap<string, string> = new Map();
      for (const span of spans) {
        const lost = lostFormats(span, format);
        for (const [type, value] of lost) {
          if (previous.get(type) !== value) addCount(counts, type);
        }
        previous = lost;
      }
    }
    countLostFormats(children, format, counts);
  }
}

/** Reads what is on screen now. It changes neither the document nor the selection. */
export function buildPageFile(
  source: PageExportSource,
  title: string,
  format: PageExportFormat,
): PageFile {
  const incomplete: Counts = new Map();
  let document: JSONContent;
  if (source instanceof Editor) {
    document = source.getJSON();
  } else {
    document = withStoredNames(readableContent(source));
    countUnknownMarks(source, incomplete);
  }
  const { blocks, unsupported } = documentToBlocks(document);
  const heading = pageDisplayTitle(title);
  const addAll = (counts: ReadonlyMap<string, number>): void => {
    for (const [type, count] of counts) addCount(incomplete, type, count);
  };
  addAll(unsupported);
  countLostFormats(blocks, format, incomplete);

  if (format === 'html') {
    const written = blocksToHtml(blocks, { title: heading });
    addAll(written.unsupported);
    const name = downloadFileName(title, DEFAULT_FILE_NAME, 'html');
    return { name, mediaType: 'text/html', content: written.html, incomplete };
  }
  const annotations = {
    bold: false,
    italic: false,
    strikethrough: false,
    underline: false,
    code: false,
    color: 'default',
  };
  const titleBlock: MarkdownBlock = {
    type: 'heading1',
    text: [{ text: heading, annotations, link: null }],
  };
  const written = blocksToMarkdown([titleBlock, ...blocks]);
  addAll(written.unsupported);
  const name = downloadFileName(title, DEFAULT_FILE_NAME, 'md');
  return { name, mediaType: 'text/markdown', content: written.markdown, incomplete };
}

/** Returns an empty text when the file has everything. */
export function exportStatusText(
  format: PageExportFormat,
  incomplete: ReadonlyMap<string, number>,
): string {
  if (incomplete.size === 0) return '';
  const types = [...incomplete].map(([type, count]) => `${type} (${count})`).join(', ');
  return `The ${FORMAT_LABELS[format]} file was created, but it does not have everything. Not exported completely: ${types}`;
}
