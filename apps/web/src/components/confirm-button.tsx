import { useEffect, useState } from 'react';
import type { ReactElement } from 'react';

/** Longer than the pause within a double tap. */
const CONFIRM_AFTER_MS = 500;

/**
 * The confirmation can open under the pointer or finger that asked for it, so the second half of a
 * double click or double tap, or a held `Enter`, must not answer it. Not every browser counts taps in
 * `detail`, therefore clicks and taps also do nothing right after the button appeared.
 */
export function ConfirmButton(props: {
  readonly className: string;
  /** Without it the button submits its form. */
  readonly onConfirm?: () => void;
  /** The accessible name, when the text alone does not say what it confirms. */
  readonly label?: string;
  readonly isDisabled?: boolean;
  readonly children: string;
}): ReactElement {
  const [isReady, setIsReady] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setIsReady(true), CONFIRM_AFTER_MS);
    return () => clearTimeout(timer);
  }, []);
  return (
    <button
      type={props.onConfirm === undefined ? 'submit' : 'button'}
      className={props.className}
      aria-label={props.label}
      disabled={props.isDisabled}
      aria-disabled={!isReady}
      onClick={(event) => {
        // A click from the keyboard has a `detail` of 0.
        if (event.detail > 1 || (event.detail === 1 && !isReady)) event.preventDefault();
        else props.onConfirm?.();
      }}
      onKeyDown={(event) => {
        if (event.repeat) event.preventDefault();
      }}
    >
      {props.children}
    </button>
  );
}
