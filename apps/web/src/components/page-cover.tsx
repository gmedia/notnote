import type { ReactElement } from 'react';

export interface PageCoverProps {
  readonly url: string;
  readonly isHidden: boolean;
  /** `null` while the page cannot be changed. */
  readonly onChange: (() => void) | null;
  readonly onRemove: () => void;
  readonly onFail: (url: string) => void;
}

/**
 * The image comes from a host that anybody with edit access may choose. It is only ever loaded by
 * this element, which does not say which page asks.
 */
export function PageCover(props: PageCoverProps): ReactElement {
  return (
    <div className="nn-cover" data-testid="page-cover" hidden={props.isHidden}>
      <img
        key={props.url}
        referrerPolicy="no-referrer"
        loading="lazy"
        src={props.url}
        alt=""
        onError={() => props.onFail(props.url)}
      />
      {props.onChange !== null ? (
        <div className="nn-cover-actions">
          <button
            type="button"
            className="nn-overlay-button"
            data-appearance="change-cover"
            aria-label="Change cover"
            onClick={props.onChange}
          >
            Change
          </button>
          <button
            type="button"
            className="nn-overlay-button"
            aria-label="Remove cover"
            onClick={props.onRemove}
          >
            Remove
          </button>
        </div>
      ) : null}
    </div>
  );
}
