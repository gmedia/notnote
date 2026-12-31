import { useEffect, useRef, useState } from 'react';
import type { ReactElement, ReactNode } from 'react';
import { restoreLostFocus } from '../restore-focus.js';
import type { Outcome } from '../shell-context.js';
import type { PageAppearance, PageDto } from '../types.js';
import { CoverDialog } from './cover-dialog.js';
import { EmojiPicker } from './emoji-picker.js';
import { Icon } from './icons.js';
import { PageCover } from './page-cover.js';

export interface PageAppearanceHeadProps {
  readonly icon: string | null;
  readonly cover: string | null;
  readonly readOnly: boolean;
  readonly isHidden: boolean;
  readonly onChange: (appearance: PageAppearance) => Promise<Outcome<PageDto>>;
  /** Renders the cover above the page column and the icon with its buttons inside it. */
  readonly children: (cover: ReactNode, head: ReactNode) => ReactNode;
}

const focusOn = (name: string): void => restoreLostFocus(`[data-appearance="${name}"]`);

export function PageAppearanceControls(props: PageAppearanceHeadProps): ReactElement {
  const { icon, cover, readOnly } = props;
  const [dialog, setDialog] = useState<'icon' | 'cover' | null>(null);
  const [failedCover, setFailedCover] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const isBroken = cover !== null && failedCover === cover;
  const focusCoverRef = useRef(false);

  // Only once the dialog has closed can the focus leave it. Effects of the dialog run first.
  useEffect(() => {
    if (dialog !== null || !focusCoverRef.current) return;
    focusCoverRef.current = false;
    focusOn('change-cover');
  }, [dialog]);

  const apply = async (appearance: PageAppearance): Promise<string | null> => {
    setError(null);
    const outcome = await props.onChange(appearance);
    return outcome.ok ? null : outcome.message;
  };

  /** The button that asked may be gone with the change, so the focus goes to its successor. */
  const change = (appearance: PageAppearance, focus: string): void => {
    void apply(appearance).then((message) => {
      setError(message);
      if (message === null) focusOn(focus);
    });
  };

  const openCover = readOnly ? null : () => setDialog('cover');
  const removeCover = (): void => change({ cover: null }, 'add-cover');

  const coverImage =
    cover !== null && !isBroken ? (
      <PageCover
        url={cover}
        isHidden={props.isHidden}
        onChange={openCover}
        onRemove={removeCover}
        onFail={setFailedCover}
      />
    ) : null;

  const head = (
    <>
      {icon !== null ? (
        <div className="nn-page-icon-line">
          {readOnly ? (
            <span className="nn-page-icon" role="img" aria-label={`Page icon ${icon}`}>
              {icon}
            </span>
          ) : (
            <button
              type="button"
              className="nn-page-icon"
              data-appearance="change-icon"
              aria-label={`Change icon ${icon}`}
              onClick={() => setDialog('icon')}
            >
              {icon}
            </button>
          )}
        </div>
      ) : null}
      <div className="nn-appearance-actions">
        {!readOnly ? (
          <>
            {icon === null ? (
              <button
                type="button"
                className="nn-quiet-button"
                data-appearance="add-icon"
                onClick={() => setDialog('icon')}
              >
                <Icon name="smile" />
                Add icon
              </button>
            ) : null}
            {cover === null ? (
              <button
                type="button"
                className="nn-quiet-button"
                data-appearance="add-cover"
                onClick={() => setDialog('cover')}
              >
                <Icon name="image" />
                Add cover
              </button>
            ) : null}
          </>
        ) : null}
      </div>
      {isBroken ? (
        <div className="nn-cover-broken" data-testid="cover-broken">
          <span className="nn-muted">The cover image could not be loaded.</span>
          {!readOnly ? (
            <>
              <button
                type="button"
                className="nn-quiet-button"
                data-appearance="change-cover"
                aria-label="Change cover"
                onClick={() => setDialog('cover')}
              >
                Change
              </button>
              <button
                type="button"
                className="nn-quiet-button"
                aria-label="Remove cover"
                onClick={removeCover}
              >
                Remove
              </button>
            </>
          ) : null}
        </div>
      ) : null}
      {error !== null ? (
        <div role="alert" data-testid="appearance-error">
          {error}
        </div>
      ) : null}
      <EmojiPicker
        isOpen={dialog === 'icon' && !readOnly}
        hasIcon={icon !== null}
        onPick={(emoji) => {
          setDialog(null);
          change({ icon: emoji }, emoji === null ? 'add-icon' : 'change-icon');
        }}
        onClose={() => setDialog(null)}
      />
      <CoverDialog
        isOpen={dialog === 'cover' && !readOnly}
        initial={cover ?? ''}
        onSave={(url) => apply({ cover: url })}
        onClose={() => {
          focusCoverRef.current = true;
          setDialog(null);
        }}
      />
    </>
  );

  return <>{props.children(coverImage, head)}</>;
}
