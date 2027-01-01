import { useEffect, useState } from 'react';
import type { ReactElement } from 'react';
import type { Editor } from '@tiptap/core';
import { editorScopeOf } from '../editor-scope.js';
import {
  OUTLINE_SIDE_QUERY,
  activeHeadingIndex,
  headingElement,
  outlineLabel,
  outlineOfDocument,
  readOutlineVisible,
  revealHeading,
  sameOutline,
  writeOutlineVisible,
} from '../page-outline.js';
import type { OutlineHeading } from '../page-outline.js';
import { Icon } from './icons.js';

const EMPTY: readonly OutlineHeading[] = [];
const ACTIVE_OFFSET = 24;

function browserStorage(): Storage | undefined {
  try {
    return typeof window === 'undefined' ? undefined : window.localStorage;
  } catch {
    return undefined;
  }
}

/** Whether the page has room for an outline beside it. */
export function useOutlineSide(): boolean {
  const read = (): boolean =>
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia(OUTLINE_SIDE_QUERY).matches;
  const [isSide, setSide] = useState(read);
  useEffect(() => {
    if (typeof window.matchMedia !== 'function') return;
    const query = window.matchMedia(OUTLINE_SIDE_QUERY);
    const sync = (): void => setSide(query.matches);
    query.addEventListener('change', sync);
    return () => query.removeEventListener('change', sync);
  }, []);
  return isSide;
}

/**
 * The headings of the open editor, updated after every change of the document. It only listens
 * while it is needed, and keeps the same array when the headings did not change.
 */
export function usePageOutline(
  editor: Editor | null,
  enabled: boolean,
  scopeKey: string | null,
): readonly OutlineHeading[] {
  const [stored, setStored] = useState<{
    readonly editor: Editor;
    readonly scope: string | null;
    readonly headings: readonly OutlineHeading[];
  } | null>(null);
  const isCurrent =
    editor !== null &&
    enabled &&
    !editor.isDestroyed &&
    (scopeKey === null || editorScopeOf(editor) === scopeKey);
  const headings =
    isCurrent && stored !== null && stored.editor === editor && stored.scope === scopeKey
      ? stored.headings
      : EMPTY;
  useEffect(() => {
    if (!isCurrent || editor === null) return;
    const update = (): void => {
      if (editor.isDestroyed) return;
      const next = outlineOfDocument(editor.state.doc);
      setStored((previous) =>
        previous !== null &&
        previous.editor === editor &&
        previous.scope === scopeKey &&
        sameOutline(previous.headings, next)
          ? previous
          : { editor, scope: scopeKey, headings: next },
      );
    };
    update();
    editor.on('update', update);
    return () => {
      editor.off('update', update);
    };
  }, [editor, isCurrent, scopeKey]);
  return headings;
}

export interface PageOutlineProps {
  /** Null when no page editor is open. */
  readonly editor: Editor | null;
  /** The page the editor must belong to. */
  readonly scopeKey: string | null;
}

/** The outline beside a wide page. A page with fewer than two headings has none. */
export function PageOutline({ editor, scopeKey }: PageOutlineProps): ReactElement | null {
  const isSide = useOutlineSide();
  const [isVisible, setVisible] = useState(() => readOutlineVisible(browserStorage()));
  const enabled = isSide && scopeKey !== null;
  const headings = usePageOutline(editor, enabled, scopeKey);
  const [activeIndex, setActiveIndex] = useState<number | null>(null);
  const usable =
    enabled &&
    editor !== null &&
    !editor.isDestroyed &&
    (scopeKey === null || editorScopeOf(editor) === scopeKey);

  useEffect(() => {
    if (!usable || !isVisible || editor === null || headings.length < 2) {
      setActiveIndex(null);
      return;
    }
    const container = editor.view.dom.closest('.nn-scroll');
    const update = (): void => {
      const containerRect =
        container instanceof HTMLElement ? container.getBoundingClientRect() : null;
      const top = containerRect?.top ?? 0;
      const tops = headings.map((heading) => {
        const dom = headingElement(editor, heading);
        if (dom === null || dom.getClientRects().length === 0) return null;
        const rect = dom.getBoundingClientRect();
        if (
          containerRect !== null &&
          (rect.bottom <= containerRect.top || rect.top >= containerRect.bottom)
        ) {
          return null;
        }
        return rect.top - top;
      });
      const next = activeHeadingIndex(tops, ACTIVE_OFFSET);
      setActiveIndex((previous) => (previous === next ? previous : next));
    };
    let frame: number | null = null;
    const schedule = (): void => {
      if (frame !== null) return;
      frame = window.requestAnimationFrame(() => {
        frame = null;
        update();
      });
    };
    update();
    container?.addEventListener('scroll', schedule, { passive: true });
    window.addEventListener('resize', schedule);
    return () => {
      if (frame !== null) window.cancelAnimationFrame(frame);
      container?.removeEventListener('scroll', schedule);
      window.removeEventListener('resize', schedule);
    };
  }, [usable, isVisible, editor, headings]);

  if (!usable || headings.length < 2 || editor === null) return null;

  const chooseVisible = (next: boolean): void => {
    setVisible(next);
    writeOutlineVisible(browserStorage(), next);
  };

  if (!isVisible) {
    return (
      <div className="nn-outline-collapsed">
        <button
          type="button"
          className="nn-icon-button"
          aria-label="Show outline"
          title="Show outline"
          data-testid="outline-toggle"
          onClick={() => chooseVisible(true)}
        >
          <Icon name="outline" />
        </button>
      </div>
    );
  }

  return (
    <aside className="nn-outline" aria-label="Outline" data-testid="page-outline">
      <div className="nn-outline-head">
        <h2>Outline</h2>
        <button
          type="button"
          className="nn-icon-button"
          aria-label="Hide outline"
          title="Hide outline"
          data-testid="outline-toggle"
          onClick={() => chooseVisible(false)}
        >
          <Icon name="close" />
        </button>
      </div>
      <nav aria-label="Page headings">
        <ul className="nn-outline-list">
          {headings.map((heading, index) => (
            <li key={index}>
              <button
                type="button"
                className="nn-outline-item"
                data-level={heading.level}
                data-testid="outline-item"
                aria-current={activeIndex === index ? 'location' : undefined}
                onClick={() => {
                  revealHeading(editor, heading);
                }}
              >
                {outlineLabel(heading.text)}
              </button>
            </li>
          ))}
        </ul>
      </nav>
    </aside>
  );
}
