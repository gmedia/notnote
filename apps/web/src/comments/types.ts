/** The shapes of the comment and inbox routes, see "Comments and inbox" in the API README. */

export interface CommentPerson {
  readonly userId: string;
  /** Null when the API may no longer tell the name. */
  readonly displayName: string | null;
}

export type CommentPart =
  { readonly type: 'text'; readonly text: string } | ({ readonly type: 'mention' } & CommentPerson);

export type CommentPartInput =
  | { readonly type: 'text'; readonly text: string }
  | { readonly type: 'mention'; readonly userId: string };

export interface CommentAnchor {
  readonly id: string;
  readonly quote: string;
}

export interface Comment {
  readonly id: string;
  readonly author: CommentPerson | null;
  readonly parts: readonly CommentPart[];
  readonly createdAt: string;
  readonly editedAt: string | null;
  readonly deleted: boolean;
}

export interface CommentThread {
  readonly id: string;
  readonly anchor: CommentAnchor | null;
  readonly createdAt: string;
  readonly resolvedAt: string | null;
  readonly resolvedBy: CommentPerson | null;
  readonly commentCount: number;
  readonly comments: readonly Comment[];
}

export interface InboxEntry {
  readonly id: string;
  readonly kind: 'mention' | 'reply';
  readonly createdAt: string;
  readonly readAt: string | null;
  readonly page: { readonly id: string; readonly title: string; readonly icon: string | null };
  readonly threadId: string;
  readonly comment: Comment;
}

export interface Member {
  readonly userId: string;
  readonly displayName: string;
}
