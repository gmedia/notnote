import { useState, useSyncExternalStore } from 'react';
import type { ReactElement } from 'react';
import { commentDrafts, draftKey } from '../../comments/drafts.js';
import type { CommentDraft } from '../../comments/drafts.js';
import { pageDisplayTitle } from '../../tree-model.js';
import type { PageDto } from '../../types.js';

export interface UnsentCommentsProps {
  readonly subject: string;
  readonly workspaceId: string | null;
  /** The page whose comments panel is open, so its texts are on screen. */
  readonly shownPageId: string | null;
  readonly pages: readonly PageDto[];
  readonly onShow: (pageId: string) => void;
}

interface PageDrafts {
  readonly pageId: string;
  readonly drafts: readonly CommentDraft[];
}

function byPage(drafts: readonly CommentDraft[]): PageDrafts[] {
  const pages = new Map<string, CommentDraft[]>();
  for (const draft of drafts) {
    const list = pages.get(draft.scope.pageId);
    if (list === undefined) pages.set(draft.scope.pageId, [draft]);
    else list.push(draft);
  }
  return [...pages].map(([pageId, list]) => ({ pageId, drafts: list }));
}

function UnsentPage(props: {
  readonly entry: PageDrafts;
  readonly page: PageDto | undefined;
  readonly onShow: (pageId: string) => void;
}): ReactElement {
  const { entry, page } = props;
  const [copied, setCopied] = useState<'yes' | 'failed' | null>(null);
  const failed = entry.drafts.find((draft) => draft.error !== null);
  const where =
    page === undefined
      ? 'a page that is not in your page list'
      : `“${pageDisplayTitle(page.title)}”`;
  // The text is the user's own, but it belongs to a page that may be closed to them, so it is only
  // shown when it cannot be copied.
  const text = entry.drafts.map((draft) => draft.value.text).join('\n\n');
  const copy = async (): Promise<void> => {
    try {
      // Missing on a page that is served over plain HTTP.
      await navigator.clipboard.writeText(text);
      setCopied('yes');
    } catch {
      setCopied('failed');
    }
  };
  return (
    <div
      className="nn-unsent"
      data-testid="unsent-comments"
      role={failed === undefined ? 'status' : 'alert'}
    >
      <p>
        {failed === undefined
          ? `A comment on ${where} is not sent. The text is kept until this tab closes.`
          : `A comment on ${where} could not be sent. ${failed.error?.replace('Not sent. ', '')} The text is kept.`}
      </p>
      {page === undefined ? (
        <button type="button" className="nn-button" onClick={() => void copy()}>
          {copied === 'yes' ? 'Copied' : 'Copy text'}
        </button>
      ) : (
        <button type="button" className="nn-button" onClick={() => props.onShow(entry.pageId)}>
          Show comment
        </button>
      )}
      <button
        type="button"
        className="nn-button"
        onClick={() => {
          for (const draft of entry.drafts) {
            commentDrafts.discard(draftKey(draft.scope, draft.target));
          }
        }}
      >
        Discard text
      </button>
      {copied === 'failed' ? (
        <textarea aria-label="Unsent text" readOnly rows={3} value={text} />
      ) : null}
    </div>
  );
}

/** Says where typed comments are kept that are not on screen, so that none is lost unnoticed. */
export function UnsentComments(props: UnsentCommentsProps): ReactElement {
  const all = useSyncExternalStore(
    commentDrafts.subscribe,
    commentDrafts.getAll,
    commentDrafts.getAll,
  );
  const hidden = all.filter(
    ({ scope, value }) =>
      scope.subject === props.subject &&
      scope.workspaceId === props.workspaceId &&
      scope.pageId !== props.shownPageId &&
      value.text.trim() !== '',
  );
  return (
    <>
      {byPage(hidden).map((entry) => (
        <UnsentPage
          key={entry.pageId}
          entry={entry}
          page={props.pages.find((page) => page.id === entry.pageId)}
          onShow={props.onShow}
        />
      ))}
    </>
  );
}
