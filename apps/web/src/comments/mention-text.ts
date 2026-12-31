/**
 * The text of a comment field with its mentions. A mention is the range of `@Name` in the text; an
 * edit inside such a range turns it into plain text, so that nobody is notified by half a name.
 */
import type { CommentPart, CommentPartInput } from './types.js';

export const MAX_COMMENT_TEXT_LENGTH = 5_000;
export const MAX_COMMENT_MENTIONS = 50;
export const UNKNOWN_NAME = 'Unknown person';

export interface Mention {
  readonly userId: string;
  readonly start: number;
  readonly end: number;
}

export interface MentionText {
  readonly text: string;
  readonly mentions: readonly Mention[];
}

export const EMPTY_TEXT: MentionText = { text: '', mentions: [] };

/** Keeps the mentions that the change from the old text to `next` did not touch. */
export function changeText(previous: MentionText, next: string): MentionText {
  const old = previous.text;
  const shorter = Math.min(old.length, next.length);
  let head = 0;
  while (head < shorter && old[head] === next[head]) head += 1;
  let tail = 0;
  while (tail < shorter - head && old[old.length - 1 - tail] === next[next.length - 1 - tail]) {
    tail += 1;
  }
  const changedEnd = old.length - tail;
  const shift = next.length - old.length;
  const mentions = previous.mentions.flatMap((mention) => {
    if (mention.end <= head) return [mention];
    if (mention.start >= changedEnd) {
      return [{ ...mention, start: mention.start + shift, end: mention.end + shift }];
    }
    return [];
  });
  return { text: next, mentions };
}

export interface MentionQuery {
  /** Where the `@` is. */
  readonly start: number;
  readonly query: string;
}

/** The `@...` that the user is typing at the caret, or null. */
export function mentionQueryAt(value: MentionText, caret: number): MentionQuery | null {
  const start = value.text.lastIndexOf('@', caret - 1);
  if (start < 0 || caret - start > 41) return null;
  const before = value.text[start - 1];
  if (before !== undefined && !/[\s(]/.test(before)) return null;
  const query = value.text.slice(start + 1, caret);
  if (/^\s|\n/.test(query)) return null;
  if (value.mentions.some((mention) => start >= mention.start && start < mention.end)) return null;
  return { start, query };
}

/** Replaces the typed `@...` by the mention and a space. Returns the new caret place too. */
export function insertMention(
  value: MentionText,
  at: MentionQuery,
  person: { readonly userId: string; readonly displayName: string },
): { readonly value: MentionText; readonly caret: number } {
  const end = at.start + 1 + at.query.length;
  const label = `@${person.displayName}`;
  const text = `${value.text.slice(0, at.start)}${label} ${value.text.slice(end)}`;
  const moved = changeText(value, text);
  const mention = { userId: person.userId, start: at.start, end: at.start + label.length };
  const others = moved.mentions.filter(
    (other) => other.end <= mention.start || other.start >= mention.end,
  );
  return {
    value: { text, mentions: [...others, mention].sort((a, b) => a.start - b.start) },
    caret: mention.end + 1,
  };
}

/** What is sent. White space around the whole comment is not part of it. */
export function toParts({ text, mentions }: MentionText): CommentPartInput[] {
  const parts: CommentPartInput[] = [];
  let at = 0;
  const addText = (piece: string): void => {
    if (piece !== '') parts.push({ type: 'text', text: piece });
  };
  for (const mention of mentions) {
    addText(text.slice(at, mention.start));
    parts.push({ type: 'mention', userId: mention.userId });
    at = mention.end;
  }
  addText(text.slice(at));
  const first = parts[0];
  if (first?.type === 'text') parts[0] = { type: 'text', text: first.text.trimStart() };
  const last = parts.at(-1);
  if (last?.type === 'text') parts[parts.length - 1] = { type: 'text', text: last.text.trimEnd() };
  return parts.filter((part) => part.type === 'mention' || part.text !== '');
}

export function fromParts(parts: readonly CommentPart[]): MentionText {
  let text = '';
  const mentions: Mention[] = [];
  for (const part of parts) {
    if (part.type === 'text') {
      text += part.text;
      continue;
    }
    const label = `@${part.displayName ?? UNKNOWN_NAME}`;
    mentions.push({ userId: part.userId, start: text.length, end: text.length + label.length });
    text += label;
  }
  return { text, mentions };
}

/** The reason why the text cannot be sent, or null. */
export function sendProblem(value: MentionText): string | null {
  const parts = toParts(value);
  if (parts.length === 0) return 'Write something first.';
  const length = parts.reduce(
    (sum, part) => sum + (part.type === 'text' ? part.text.length : 0),
    0,
  );
  if (length > MAX_COMMENT_TEXT_LENGTH) {
    return `A comment has at most ${MAX_COMMENT_TEXT_LENGTH.toLocaleString('en-US')} characters.`;
  }
  if (parts.filter((part) => part.type === 'mention').length > MAX_COMMENT_MENTIONS) {
    return `A comment has at most ${MAX_COMMENT_MENTIONS} mentions.`;
  }
  return null;
}
