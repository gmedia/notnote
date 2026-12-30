import type { FocusEvent, KeyboardEvent } from 'react';
import type { AfterEdit } from '../use-cell-edits.js';

/** What a key does in every editor, or null if the control handles the key itself. */
export function editorKeyAction(event: KeyboardEvent): AfterEdit | 'cancel' | null {
  if (event.nativeEvent.isComposing) return null;
  if (event.key === 'Escape') return 'cancel';
  if (event.key === 'Tab') return event.shiftKey ? 'previous' : 'next';
  return event.key === 'Enter' && !event.shiftKey ? 'stay' : null;
}

/** The element keeps the focus when the whole window loses it, and then nothing was left. */
export function isCellLeft(event: FocusEvent): boolean {
  return document.activeElement !== event.target;
}
