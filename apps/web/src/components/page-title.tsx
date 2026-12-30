import { useEffect, useLayoutEffect, useRef, useSyncExternalStore } from 'react';
import type { KeyboardEvent, ReactElement, RefObject } from 'react';
import { titleDrafts } from '../title-drafts.js';
import type { TitleRename } from '../title-drafts.js';
import { pageDisplayTitle } from '../tree-model.js';

export interface PageTitleProps {
  readonly draftKey: string;
  readonly title: string;
  readonly readOnly: boolean;
  /** A new number asks to focus the field and select the title. */
  readonly focusRequest: number | null;
  readonly onType: (title: string) => void;
  readonly onRename: TitleRename;
  readonly onEnter: () => void;
}

/** Where the browser cannot size a field to its text, the height follows here. */
export function useFieldHeight(ref: RefObject<HTMLTextAreaElement | null>, value: string): void {
  useLayoutEffect(() => {
    const field = ref.current;
    if (field === null || CSS.supports('field-sizing', 'content')) return;
    field.style.height = 'auto';
    field.style.height = `${field.scrollHeight}px`;
  }, [ref, value]);
}

/** The page title as large text that is edited in place. Enter or leaving saves, Escape cancels. */
export function PageTitle(props: PageTitleProps): ReactElement {
  const draft = useSyncExternalStore(
    titleDrafts.subscribe,
    () => titleDrafts.get(props.draftKey),
    () => titleDrafts.get(props.draftKey),
  );
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const value = draft?.text ?? props.title;

  useEffect(() => {
    if (props.focusRequest === null) return;
    inputRef.current?.focus();
    inputRef.current?.select();
  }, [props.focusRequest]);

  useFieldHeight(inputRef, value);

  const save = (): void => {
    void titleDrafts.save(props.draftKey, props.onRename);
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>): void => {
    if (event.nativeEvent.isComposing) return;
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') save();
    if (event.key === 'Enter') {
      event.preventDefault();
      save();
      props.onEnter();
    } else if (event.key === 'Escape') {
      event.preventDefault();
      titleDrafts.discard(props.draftKey);
      event.currentTarget.blur();
    }
  };

  return (
    <div className="nn-title">
      <h2>
        <textarea
          ref={inputRef}
          rows={1}
          aria-label="Page title"
          data-testid="page-title"
          placeholder="Untitled"
          value={value}
          readOnly={props.readOnly}
          onChange={(event) => {
            const text = event.currentTarget.value.replace(/[\r\n]+/g, ' ');
            titleDrafts.edit(props.draftKey, text, props.title);
            props.onType(text);
          }}
          onBlur={save}
          onKeyDown={handleKeyDown}
        />
      </h2>
      {draft?.conflict ? (
        <div className="nn-title-unsaved" role="alert" data-testid="title-conflict">
          <span>
            The title was changed elsewhere, so yours was not sent. Stored now: “
            {pageDisplayTitle(draft.base)}”. Yours: “{pageDisplayTitle(draft.text)}”.
          </span>
          <button
            type="button"
            className="nn-button"
            onClick={() => void titleDrafts.replace(props.draftKey, props.onRename)}
          >
            Use my title
          </button>
          <button
            type="button"
            className="nn-button"
            onClick={() => titleDrafts.discard(props.draftKey)}
          >
            Keep stored title
          </button>
        </div>
      ) : draft?.status === 'failed' ? (
        <div className="nn-title-unsaved" role="alert" data-testid="title-unsaved">
          <span>The title is not saved.</span>
          <button type="button" className="nn-button" onClick={save}>
            Retry title
          </button>
          <button
            type="button"
            className="nn-button"
            onClick={() => titleDrafts.discard(props.draftKey)}
          >
            Discard title
          </button>
        </div>
      ) : null}
    </div>
  );
}
