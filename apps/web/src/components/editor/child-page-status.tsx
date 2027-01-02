import { useEffect, useRef, useState } from 'react';
import type { ReactElement } from 'react';
import type { Editor } from '@tiptap/core';
import { NEW_CHILD_PAGE_TITLE, insertChildPage } from '../../editor/child-page.js';
import type { TrackedPlace } from '../../editor/insert-blocks.js';
import type { MentionState } from '../../page-mentions.js';
import { textBox, useFloating } from './use-editor.js';

interface Progress {
  readonly place: TrackedPlace;
  readonly hasFailed: boolean;
}

export interface ChildPageCreation {
  readonly progress: Progress | null;
  /** Creates a page inside the open one and puts its block at the place. */
  readonly create: (place: TrackedPlace) => void;
  readonly dismiss: () => void;
}

export function useChildPageCreation(
  editor: Editor,
  pages: MentionState | undefined,
): ChildPageCreation {
  const [progress, setProgress] = useState<Progress | null>(null);
  /** The request that the status is about. An older one still adds its block. */
  const latest = useRef<TrackedPlace | null>(null);
  const isMounted = useRef(true);
  useEffect(() => {
    isMounted.current = true;
    return () => {
      isMounted.current = false;
    };
  }, []);

  const show = (place: TrackedPlace, next: Progress | null): void => {
    if (isMounted.current && latest.current === place) setProgress(next);
  };
  const create = (place: TrackedPlace): void => {
    if (pages === undefined) return;
    latest.current = place;
    show(place, { place, hasFailed: false });
    pages
      .createChildPage(NEW_CHILD_PAGE_TITLE)
      .catch(() => null)
      .then((page) => {
        // Another page is open now. The new one is in the page tree.
        if (editor.isDestroyed) return;
        if (page === null) {
          show(place, { place, hasFailed: true });
          return;
        }
        insertChildPage(editor, place.pos, page);
        place.stop();
        show(place, null);
      });
  };
  const dismiss = (): void => {
    progress?.place.stop();
    setProgress(null);
  };
  return { progress, create, dismiss };
}

interface ChildPageStatusProps {
  readonly editor: Editor;
  readonly creation: ChildPageCreation;
}

/** Says at the place of the new block that the page is on its way, or that it was not created. */
export function ChildPageStatus(props: ChildPageStatusProps): ReactElement | null {
  const { editor, creation } = props;
  const { progress, create, dismiss } = creation;
  const { ref, style } = useFloating<HTMLDivElement>({
    anchor: () =>
      progress === null ? null : textBox(editor, progress.place.pos, progress.place.pos),
    prefer: 'below',
  });
  if (progress === null) return null;
  const { place, hasFailed } = progress;
  return (
    <div
      ref={ref}
      className="nn-floating nn-page-status"
      style={style}
      data-testid="child-page-status"
      data-state={hasFailed ? 'failed' : 'creating'}
    >
      {hasFailed ? (
        <>
          <p role="alert" className="nn-address-error">
            The page was not created.
          </p>
          <div className="nn-address-actions">
            <button type="button" onClick={() => create(place)}>
              Try again
            </button>
            <button
              type="button"
              onClick={() => {
                dismiss();
                editor.view.focus();
              }}
            >
              Close
            </button>
          </div>
        </>
      ) : (
        <p role="status">Creating the page…</p>
      )}
    </div>
  );
}
