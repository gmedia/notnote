import { useEffect, useRef } from 'react';
import type { ReactElement, ReactNode, RefObject } from 'react';

export interface SharePopoverProps {
  readonly isOpen: boolean;
  readonly triggerRef: RefObject<HTMLButtonElement | null>;
  readonly onClose: () => void;
  readonly children: ReactNode;
}

/** The content stays mounted while closed, so that a grant typed halfway is not lost. */
export function SharePopover(props: SharePopoverProps): ReactElement {
  const ref = useRef<HTMLDivElement>(null);
  const wasOpenRef = useRef(false);

  useEffect(() => {
    if (props.isOpen) {
      wasOpenRef.current = true;
      ref.current?.querySelector<HTMLElement>('input')?.focus();
      const closeOutside = (event: Event): void => {
        const target = event.target as Node;
        if (ref.current?.contains(target) || props.triggerRef.current?.contains(target)) return;
        props.onClose();
      };
      document.addEventListener('pointerdown', closeOutside, true);
      document.addEventListener('focusin', closeOutside);
      return () => {
        document.removeEventListener('pointerdown', closeOutside, true);
        document.removeEventListener('focusin', closeOutside);
      };
    }
    const hadFocus = ref.current?.contains(document.activeElement) === true;
    if (wasOpenRef.current && (hadFocus || document.activeElement === document.body)) {
      props.triggerRef.current?.focus();
    }
    wasOpenRef.current = false;
    return undefined;
  }, [props.isOpen]);

  return (
    <section aria-label="Page sharing" id="nn-share" className="nn-share" hidden={!props.isOpen}>
      <div
        ref={ref}
        role="dialog"
        aria-label="Share page"
        onKeyDown={(event) => {
          if (event.key !== 'Escape') return;
          event.preventDefault();
          props.onClose();
        }}
      >
        <h2>Share this page</h2>
        {props.children}
      </div>
    </section>
  );
}
