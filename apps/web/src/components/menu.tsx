import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import type { CSSProperties, KeyboardEvent, ReactElement, ReactNode } from 'react';
import { nextListIndex } from '../list-keys.js';

export interface MenuItem {
  readonly id: string;
  readonly label: ReactNode;
  readonly onSelect: () => void;
  readonly tone?: 'danger';
  readonly disabled?: boolean;
  /** Set for a choice out of several; the item is then a radio item. */
  readonly checked?: boolean;
  readonly dataId?: string;
  /** Draws a line above the item to start a group. */
  readonly startsGroup?: boolean;
}

export interface MenuProps {
  readonly label: string;
  readonly items: readonly MenuItem[];
  readonly trigger: ReactNode;
  readonly triggerClassName: string;
  readonly triggerLabel?: string;
  triggerProps?: Readonly<Record<string, string | number | boolean | undefined>>;
  readonly triggerDescribedBy?: string;
  /** Keeps the closed menu in the DOM, so that its items are readable without opening it. */
  readonly keepMounted?: boolean;
  keepOpenOnSelect?: boolean;
  itemRole?: 'menuitemcheckbox';
  /** Counts up to open the menu from outside, for example from a keyboard shortcut of a list. */
  readonly openRequest?: number;
  /** Runs before the trigger takes the focus, to note where it was. */
  readonly onTriggerPointerDown?: () => void;
  /** Reports opening and closing, for content that is only needed while the menu is open. */
  readonly onOpenChange?: (isOpen: boolean) => void;
  /** Content after the items, such as a list of headings and a summary. */
  readonly afterItems?: (close: () => void) => ReactNode;
}

const MENU_WIDTH = 220;

function placeBelow(trigger: DOMRect, height: number): CSSProperties {
  const left = Math.max(8, Math.min(trigger.left, window.innerWidth - MENU_WIDTH - 8));
  const fitsBelow = trigger.bottom + 4 + height <= window.innerHeight - 8;
  const top = fitsBelow ? trigger.bottom + 4 : Math.max(8, trigger.top - 4 - height);
  return { top, left, width: MENU_WIDTH };
}

export function Menu(props: MenuProps): ReactElement {
  const [isOpen, setIsOpen] = useState(false);
  const [position, setPosition] = useState<CSSProperties>({});
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const menuId = useId();

  const itemElements = (): HTMLElement[] =>
    Array.from(
      menuRef.current?.querySelectorAll<HTMLElement>('[role^="menuitem"]:not(:disabled)') ?? [],
    );

  const close = (): void => {
    setIsOpen(false);
    triggerRef.current?.focus();
  };

  useLayoutEffect(() => {
    if (!isOpen || triggerRef.current === null || menuRef.current === null) return;
    setPosition(
      placeBelow(triggerRef.current.getBoundingClientRect(), menuRef.current.offsetHeight),
    );
    const items = itemElements();
    const checked = items.find((item) => item.getAttribute('aria-checked') === 'true');
    (checked ?? items[0])?.focus({ preventScroll: true });
  }, [isOpen]);

  const onOpenChangeRef = useRef(props.onOpenChange);
  onOpenChangeRef.current = props.onOpenChange;
  useEffect(() => {
    onOpenChangeRef.current?.(isOpen);
  }, [isOpen]);

  // A row that is shown again must not reopen for a request it already served.
  const servedRequestRef = useRef(props.openRequest);
  useEffect(() => {
    if (props.openRequest === servedRequestRef.current) return;
    servedRequestRef.current = props.openRequest;
    if (props.openRequest !== undefined && props.openRequest > 0) setIsOpen(true);
  }, [props.openRequest]);

  useEffect(() => {
    if (!isOpen) return;
    const onPointerDown = (event: PointerEvent): void => {
      const target = event.target as Node;
      if (menuRef.current?.contains(target) || triggerRef.current?.contains(target)) return;
      setIsOpen(false);
    };
    document.addEventListener('pointerdown', onPointerDown, true);
    return () => document.removeEventListener('pointerdown', onPointerDown, true);
  }, [isOpen]);

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    // The tree around a row menu has its own arrow keys.
    event.stopPropagation();
    if (event.key === 'Escape') {
      event.preventDefault();
      close();
      return;
    }
    if (event.key === 'Tab') {
      close();
      return;
    }
    const items = itemElements();
    const next = nextListIndex(
      event.key,
      items.indexOf(document.activeElement as HTMLElement),
      items.length,
    );
    if (next === null) return;
    event.preventDefault();
    items[next]?.focus();
  };

  return (
    <>
      <button
        {...props.triggerProps}
        ref={triggerRef}
        type="button"
        className={props.triggerClassName}
        aria-label={props.triggerLabel}
        aria-describedby={props.triggerDescribedBy}
        aria-haspopup="menu"
        aria-expanded={isOpen}
        aria-controls={isOpen || props.keepMounted ? menuId : undefined}
        onPointerDown={props.onTriggerPointerDown}
        onClick={(event) => {
          event.stopPropagation();
          setIsOpen((open) => !open);
        }}
        onKeyDown={(event) => {
          if (event.key !== 'ArrowDown') return;
          event.preventDefault();
          event.stopPropagation();
          setIsOpen(true);
        }}
      >
        {props.trigger}
      </button>
      {isOpen || props.keepMounted ? (
        <div
          ref={menuRef}
          id={menuId}
          className="nn-menu"
          role="menu"
          aria-label={props.label}
          hidden={!isOpen}
          style={position}
          onKeyDown={handleKeyDown}
          onClick={(event) => event.stopPropagation()}
        >
          {props.items.map((item) => (
            <button
              key={item.id}
              data-group-start={item.startsGroup === true ? '' : undefined}
              type="button"
              role={props.itemRole ?? (item.checked === undefined ? 'menuitem' : 'menuitemradio')}
              aria-checked={item.checked}
              tabIndex={-1}
              className="nn-menu-item"
              data-tone={item.tone}
              data-id={item.dataId}
              disabled={item.disabled}
              onClick={() => {
                if (!props.keepOpenOnSelect) close();
                item.onSelect();
              }}
            >
              {item.label}
            </button>
          ))}
          {props.afterItems?.(close)}
        </div>
      ) : null}
    </>
  );
}
