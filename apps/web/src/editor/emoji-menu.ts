import { createControl } from './view-controls.js';

/** Few and general. Any other emoji can come from pasted content. */
export const CALLOUT_ICONS = [
  '💡',
  '📌',
  '❗',
  '⚠️',
  '❓',
  '✅',
  '❌',
  '🔥',
  '⭐',
  '🎯',
  '📝',
  '📅',
  '🔗',
  '🔒',
  '🚧',
  '🐛',
  '🚀',
  '🎉',
  '👀',
  '👍',
  '❤️',
  '💬',
  '📣',
  '🌱',
] as const;

const COLUMNS = 8;

/** The next position when an arrow key is pressed, or null for every other key. */
export function nextIcon(index: number, key: string, count: number): number | null {
  const steps: Readonly<Record<string, number>> = {
    ArrowRight: 1,
    ArrowLeft: -1,
    ArrowDown: COLUMNS,
    ArrowUp: -COLUMNS,
  };
  const step = steps[key];
  return step === undefined ? null : (index + step + count) % count;
}

/** A menu that opens in a block. The caller removes it when `onClose` is called. */
export function createEmojiMenu(
  onPick: (icon: string) => void,
  onClose: (byKeyboard: boolean) => void,
): HTMLElement {
  const menu = document.createElement('div');
  menu.className = 'nn-emoji-menu';
  menu.contentEditable = 'false';
  menu.setAttribute('role', 'menu');
  menu.setAttribute('aria-label', 'Callout icon');
  const items = CALLOUT_ICONS.map((icon) => {
    const item = createControl(icon, 'nn-emoji');
    item.setAttribute('role', 'menuitem');
    item.textContent = icon;
    item.addEventListener('click', () => onPick(icon));
    return item;
  });
  menu.append(...items);
  menu.addEventListener('keydown', (event) => {
    event.stopPropagation();
    if (event.key === 'Escape') {
      event.preventDefault();
      onClose(true);
      return;
    }
    const index = items.findIndex((item) => item === document.activeElement);
    const next = nextIcon(index, event.key, items.length);
    if (next === null) return;
    event.preventDefault();
    items[next]?.focus();
  });
  menu.addEventListener('focusout', (event) => {
    if (!(event.relatedTarget instanceof Node && menu.contains(event.relatedTarget)))
      onClose(false);
  });
  return menu;
}
