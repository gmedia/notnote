import type { Editor } from '@tiptap/core';

export type ToolbarActionId =
  | 'bold'
  | 'italic'
  | 'strike'
  | 'code'
  | 'paragraph'
  | 'heading1'
  | 'heading2'
  | 'bulletList'
  | 'orderedList'
  | 'blockquote'
  | 'codeBlock';

export interface ToolbarActionMeta {
  readonly id: ToolbarActionId;
  readonly label: string;
  readonly activeName: string;
}

export const TOOLBAR_ACTIONS: readonly ToolbarActionMeta[] = [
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

export function runToolbarAction(editor: Editor, id: ToolbarActionId): boolean {
  if (editor.isDestroyed) return false;
  switch (id) {
    case 'bold':
      return editor.chain().focus().toggleBold().run();
    case 'italic':
      return editor.chain().focus().toggleItalic().run();
    case 'strike':
      return editor.chain().focus().toggleStrike().run();
    case 'code':
      return editor.chain().focus().toggleCode().run();
    case 'paragraph':
      return editor.chain().focus().setParagraph().run();
    case 'heading1':
      return editor.chain().focus().toggleHeading({ level: 1 }).run();
    case 'heading2':
      return editor.chain().focus().toggleHeading({ level: 2 }).run();
    case 'bulletList':
      return editor.chain().focus().toggleBulletList().run();
    case 'orderedList':
      return editor.chain().focus().toggleOrderedList().run();
    case 'blockquote':
      return editor.chain().focus().toggleBlockquote().run();
    case 'codeBlock':
      return editor.chain().focus().toggleCodeBlock().run();
    default: {
      const exhaustiveCheck: never = id;
      return exhaustiveCheck;
    }
  }
}

export function isToolbarActionActive(editor: Editor, id: ToolbarActionId): boolean {
  if (editor.isDestroyed) return false;
  switch (id) {
    case 'bold':
      return editor.isActive('bold');
    case 'italic':
      return editor.isActive('italic');
    case 'strike':
      return editor.isActive('strike');
    case 'code':
      return editor.isActive('code');
    case 'paragraph':
      return editor.isActive('paragraph');
    case 'heading1':
      return editor.isActive('heading', { level: 1 });
    case 'heading2':
      return editor.isActive('heading', { level: 2 });
    case 'bulletList':
      return editor.isActive('bulletList');
    case 'orderedList':
      return editor.isActive('orderedList');
    case 'blockquote':
      return editor.isActive('blockquote');
    case 'codeBlock':
      return editor.isActive('codeBlock');
    default: {
      const exhaustiveCheck: never = id;
      return exhaustiveCheck;
    }
  }
}
