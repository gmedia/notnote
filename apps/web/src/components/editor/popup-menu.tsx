import { useEffect, useRef } from 'react';
import type { KeyboardEvent, ReactElement, ReactNode } from 'react';
import { Icon } from './icons.js';
import type { IconName } from './icons.js';

export interface PopupItem {
  readonly id: string;
  readonly label: string;
  readonly icon?: IconName;
  /** Shown instead of an icon. */
  readonly sample?: ReactNode;
  readonly hint?: string;
  readonly disabled?: boolean;
  readonly checked?: boolean;
  readonly onSelect: () => void;
}

export interface PopupSection {
  readonly title: string;
  readonly items: readonly PopupItem[];
}

interface PopupMenuProps {
  readonly label: string;
  readonly testId: string;
  readonly sections: readonly PopupSection[];
  /** Called for Escape and Tab. The caller decides where the focus goes. */
  readonly onClose: () => void;
}

/** The position after a key, or null if the key does not move the focus. */
export function nextItem(index: number, count: number, key: string): number | null {
  if (count === 0) return null;
  switch (key) {
    case 'ArrowDown':
      return (index + 1) % count;
    case 'ArrowUp':
      return (Math.max(index, 0) - 1 + count) % count;
    case 'Home':
      return 0;
    case 'End':
      return count - 1;
    default:
      return null;
  }
}

/** A menu that takes the focus: arrow keys move, Enter chooses, Escape closes. */
export function PopupMenu({ label, testId, sections, onClose }: PopupMenuProps): ReactElement {
  const ref = useRef<HTMLDivElement>(null);
  const items = (): HTMLButtonElement[] => [
    ...(ref.current?.querySelectorAll<HTMLButtonElement>('button:not(:disabled)') ?? []),
  ];
  useEffect(() => {
    items()[0]?.focus();
  }, []);
  const onKeyDown = (event: KeyboardEvent): void => {
    event.stopPropagation();
    if (event.key === 'Escape' || event.key === 'Tab') {
      event.preventDefault();
      onClose();
      return;
    }
    const buttons = items();
    const index = buttons.findIndex((button) => button === document.activeElement);
    const next = nextItem(index, buttons.length, event.key);
    if (next === null) return;
    event.preventDefault();
    buttons[next]?.focus();
  };
  return (
    <div
      ref={ref}
      className="nn-menu"
      role="menu"
      aria-label={label}
      data-testid={testId}
      onKeyDown={onKeyDown}
    >
      {sections.map(({ title, items: sectionItems }) => (
        <div key={title} role="group" aria-label={title}>
          <div className="nn-menu-title" aria-hidden="true">
            {title}
          </div>
          {sectionItems.map((item) => (
            <button
              key={item.id}
              type="button"
              role={item.checked === undefined ? 'menuitem' : 'menuitemradio'}
              {...(item.checked === undefined ? {} : { 'aria-checked': item.checked })}
              aria-label={item.label}
              data-item={item.id}
              tabIndex={-1}
              disabled={item.disabled === true}
              onMouseDown={(event) => event.preventDefault()}
              onClick={item.onSelect}
            >
              {item.icon === undefined ? item.sample : <Icon name={item.icon} />}
              <span className="nn-menu-label">{item.label}</span>
              {item.hint === undefined ? null : <kbd aria-hidden="true">{item.hint}</kbd>}
            </button>
          ))}
        </div>
      ))}
    </div>
  );
}
