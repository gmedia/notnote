import { getSchema } from '@tiptap/core';
import type { Extensions } from '@tiptap/core';
import type { Schema } from '@tiptap/pm/model';
import { Table } from '@tiptap/extension-table';
import { TableCell } from '@tiptap/extension-table-cell';
import { TableHeader } from '@tiptap/extension-table-header';
import { TableRow } from '@tiptap/extension-table-row';
import { TaskItem } from '@tiptap/extension-task-item';
import { TaskList } from '@tiptap/extension-task-list';
import StarterKit from '@tiptap/starter-kit';
import { ColorMark } from './color-mark.js';
import { Callout, Toggle } from './container-blocks.js';
import { Column, Columns } from './columns.js';
import { Audio, Breadcrumb, Equation, Pdf, TableOfContents, Video } from './content-blocks.js';
import { isAllowedLink } from './links.js';
import {
  Bookmark,
  ChildPage,
  CodeBlockWithLanguage,
  FileBlock,
  ImageBlock,
} from './media-blocks.js';
import { Mention, SyncedBlock } from './planned-blocks.js';

/**
 * The complete schema of a page, in one place.
 *
 * The collaboration extension DELETES everything from the shared page that the schema does not
 * know, for everyone. So a tab must never edit a page whose content is newer than the tab. The
 * version tells it: every edit stores the version of the tab in the page, see `schema-guard.ts`.
 *
 * Raise `SCHEMA_VERSION` with every change of a node, a mark, an attribute or the allowed content,
 * and never remove or rename one. An attribute that is added to an existing node must have `null`
 * as its default, because any other default would be written into old pages.
 *
 * 1: the starter kit of TipTap. Pages of this version have no version in them.
 * 2: tasks, tables, toggles, callouts, images, colors, and the planned blocks.
 * 3: uploaded images and files: `name`, `fileId`, `pageId` and `uploadId`, and the `size` of a file.
 * 4: table of contents, breadcrumb, equation, video, audio and PDF.
 */
export const SCHEMA_VERSION = 4;

export const NODE_NAMES = [
  'doc',
  'text',
  'paragraph',
  'heading',
  'bulletList',
  'orderedList',
  'listItem',
  'taskList',
  'taskItem',
  'toggle',
  'callout',
  'blockquote',
  'codeBlock',
  'horizontalRule',
  'hardBreak',
  'image',
  'file',
  'table',
  'tableRow',
  'tableHeader',
  'tableCell',
  // The first schema with these had no way to create them. A `syncedBlock` still has none.
  'bookmark',
  'mention',
  'columns',
  'column',
  'syncedBlock',
  'childPage',
  'tableOfContents',
  'breadcrumb',
  'equation',
  'video',
  'audio',
  'pdf',
] as const;

export const MARK_NAMES = [
  'bold',
  'italic',
  'underline',
  'strike',
  'code',
  'link',
  'color',
] as const;

export const documentExtensions: Extensions = [
  StarterKit.configure({
    codeBlock: false,
    // The collaboration extension has its own history, which knows whose changes are whose.
    undoRedo: false,
    // Replaced by `TrailingParagraph`, which does not change a page that is only opened.
    trailingNode: false,
    dropcursor: { class: 'nn-drop-cursor' },
    link: { openOnClick: false, defaultProtocol: 'https', isAllowedUri: isAllowedLink },
  }),
  CodeBlockWithLanguage,
  TaskList,
  // The view of an item would leave the name out, and the styles need it.
  TaskItem.configure({ nested: true, HTMLAttributes: { 'data-type': 'taskItem' } }),
  // No column resizing: it writes the width into every cell of the column, so two people who
  // resize or add rows at the same time get cells with different widths.
  Table.configure({ resizable: false }),
  TableRow,
  TableHeader,
  TableCell,
  Toggle,
  Callout,
  ImageBlock,
  FileBlock,
  Bookmark,
  Mention,
  Columns,
  Column,
  SyncedBlock,
  ChildPage,
  TableOfContents,
  Breadcrumb,
  Equation,
  Video,
  Audio,
  Pdf,
  ColorMark,
];

let schema: Schema | undefined;

export function documentSchema(): Schema {
  schema ??= getSchema(documentExtensions);
  return schema;
}
