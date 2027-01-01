import { useEffect, useState } from 'react';
import type { RefObject } from 'react';
import { fieldPlaceholder } from './control-labels.js';

export interface DatabaseChoice {
  readonly dataSourceId: string;
  readonly title: string;
  /** The page that contains it, as the server sent it. */
  readonly parentId?: string;
}

export interface DatabaseNav {
  readonly status: 'loading' | 'ready' | 'error';
  readonly choices: readonly DatabaseChoice[];
  readonly selectedId: string;
  /** The page that gets the database of the open form, or `null` for the top level. */
  readonly newParentId: string | null;
}

const EMPTY: DatabaseNav = { status: 'loading', choices: [], selectedId: '', newParentId: null };

function readPanel(root: HTMLElement): DatabaseNav {
  const select = root.querySelector<HTMLSelectElement>('#database-select');
  if (select === null) return EMPTY;
  const choices = Array.from(select.options)
    .filter((option) => option.value !== '')
    .map((option) => {
      const { parentId } = option.dataset;
      const choice = { dataSourceId: option.value, title: option.textContent ?? '' };
      return parentId === undefined ? choice : { ...choice, parentId };
    });
  // The panel disables this button while it loads the list of databases.
  const form = root.querySelector<HTMLFormElement>('form[aria-label="Create database"]');
  const create = form?.querySelector<HTMLButtonElement>('button[type="submit"]');
  const hasError = root.querySelector('[data-testid="db-error"]') !== null;
  const status =
    choices.length > 0 ? 'ready' : hasError ? 'error' : create?.disabled ? 'loading' : 'ready';
  const newParentId = form?.dataset['parentId'] ?? null;
  return { status, choices, selectedId: select.value, newParentId };
}

/**
 * Fields of the panel have only an accessible name; a hint makes them readable for everyone. A cell of
 * the table needs none, because its column has a heading.
 */
function addHints(root: HTMLElement): void {
  for (const input of root.querySelectorAll<HTMLInputElement>(
    'input[aria-label]:not([placeholder], .nn-cell-input)',
  )) {
    input.placeholder = fieldPlaceholder(input.getAttribute('aria-label') ?? '');
  }
}

const isSame = (a: DatabaseNav, b: DatabaseNav): boolean => JSON.stringify(a) === JSON.stringify(b);

/**
 * Follows the database panel from outside: the list for the sidebar is the list that the panel shows,
 * so it updates with every create and rename and vanishes when the panel drops it.
 *
 * `scope` names the panel. A list that was read from another one is never returned, so that the
 * databases of a previous workspace or user do not show for even one frame.
 */
export function useDatabaseNav(rootRef: RefObject<HTMLElement | null>, scope: string): DatabaseNav {
  const [read, setRead] = useState<{ readonly scope: string; readonly nav: DatabaseNav }>({
    scope,
    nav: EMPTY,
  });

  useEffect(() => {
    const root = rootRef.current;
    if (root === null) return;
    const update = (): void => {
      addHints(root);
      const nav = readPanel(root);
      setRead((previous) =>
        previous.scope === scope && isSame(previous.nav, nav) ? previous : { scope, nav },
      );
    };
    const observer = new MutationObserver(update);
    observer.observe(root, {
      subtree: true,
      childList: true,
      characterData: true,
      attributes: true,
      attributeFilter: ['disabled', 'data-state', 'data-parent-id'],
    });
    root.addEventListener('change', update);
    update();
    return () => {
      observer.disconnect();
      root.removeEventListener('change', update);
    };
  }, [rootRef, scope]);

  return read.scope === scope ? read.nav : EMPTY;
}
