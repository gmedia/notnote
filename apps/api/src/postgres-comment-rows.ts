import type { PoolClient } from 'pg';
import type { CommentDto, CommentPartInput, CommentPersonDto } from './comments.js';

/** The columns of a comment `c`; the names do not clash with those of a thread or a notification. */
export const COMMENT_COLUMNS_SQL =
  'c.id, c.author_id, c.body, c.created_at, c.edited_at, c.deleted_at';
/** Not a plain read of `users`: its policy hides everybody who has left the workspace. */
export const NAMES_SQL = 'SELECT user_id, display_name FROM comment_user_names($1::uuid[])';

export type CommentRow = {
  id: string;
  author_id: string | null;
  body: readonly CommentPartInput[];
  created_at: Date;
  edited_at: Date | null;
  deleted_at: Date | null;
};
export type Names = ReadonlyMap<string, string>;

export const toIso = (value: Date): string => value.toISOString();
export const toPerson = (userId: string, names: Names): CommentPersonDto => ({
  userId,
  displayName: names.get(userId) ?? null,
});

/** Everybody whose name the comment shows. */
export function peopleOf(row: Pick<CommentRow, 'author_id' | 'body'>): (string | null)[] {
  return [
    row.author_id,
    ...row.body.flatMap((part) => (part.type === 'mention' ? [part.userId] : [])),
  ];
}
export async function loadNames(
  client: PoolClient,
  userIds: readonly (string | null)[],
): Promise<Names> {
  const ids = [...new Set(userIds)].filter((id) => id !== null);
  if (ids.length === 0) return new Map();
  const { rows } = await client.query<{ user_id: string; display_name: string }>(NAMES_SQL, [ids]);
  return new Map(rows.map((row) => [row.user_id, row.display_name]));
}

export function toCommentDto(row: CommentRow, names: Names): CommentDto {
  return {
    id: row.id,
    author: row.author_id === null ? null : toPerson(row.author_id, names),
    parts: row.body.map((part) =>
      part.type === 'text'
        ? { type: part.type, text: part.text }
        : { type: part.type, ...toPerson(part.userId, names) },
    ),
    createdAt: toIso(row.created_at),
    editedAt: row.edited_at === null ? null : toIso(row.edited_at),
    deleted: row.deleted_at !== null,
  };
}
