import type { Editor } from '@tiptap/core';

const scopes = new WeakMap<Editor, string>();

/** Remembers which page an editor belongs to, so its outline never shows on another page. */
export function rememberEditorScope(editor: Editor, scope: string): void {
  scopes.set(editor, scope);
}

export function editorScopeOf(editor: Editor): string | undefined {
  return scopes.get(editor);
}
