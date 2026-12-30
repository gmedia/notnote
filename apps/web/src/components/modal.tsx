import { useEffect, useRef } from 'react';
import type { ReactElement, ReactNode } from 'react';

export interface ModalProps {
  readonly isOpen: boolean;
  readonly onClose: () => void;
  readonly labelledBy?: string;
  readonly label?: string;
  readonly role?: 'dialog' | 'alertdialog';
  readonly className?: string;
  readonly children: ReactNode;
}

/**
 * A native modal dialog: the browser traps focus and makes the page behind it inert. The content
 * stays mounted while closed, so that a form keeps its draft and a running request keeps its owner.
 */
export function Modal(props: ModalProps): ReactElement {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const returnRef = useRef<Element | null>(null);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (dialog === null) return;
    if (props.isOpen && !dialog.open) {
      returnRef.current = document.activeElement;
      dialog.showModal();
      dialog.querySelector<HTMLElement>('[data-autofocus]')?.focus();
    } else if (!props.isOpen && dialog.open) {
      dialog.close();
      const target = returnRef.current;
      if (target instanceof HTMLElement && target.isConnected) target.focus();
    }
  }, [props.isOpen]);

  return (
    <dialog
      ref={dialogRef}
      className={props.className === undefined ? 'nn-modal' : `nn-modal ${props.className}`}
      role={props.role}
      aria-label={props.label}
      aria-labelledby={props.labelledBy}
      onCancel={(event) => {
        // A dialog inside this one cancels itself.
        if (event.target !== dialogRef.current) return;
        event.preventDefault();
        props.onClose();
      }}
      onKeyDown={(event) => {
        // A search field would use the first Escape to clear itself.
        if (event.key !== 'Escape' || event.defaultPrevented) return;
        event.preventDefault();
        props.onClose();
      }}
      onClick={(event) => {
        if (event.target === dialogRef.current) props.onClose();
      }}
    >
      <div className="nn-modal-body">{props.children}</div>
    </dialog>
  );
}
