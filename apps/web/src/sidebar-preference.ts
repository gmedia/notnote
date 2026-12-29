const KEY = 'notnote.sidebar';

/** An interface setting only; no page data goes into browser storage. */
export function readSidebarCollapsed(storage: Pick<Storage, 'getItem'> | undefined): boolean {
  try {
    return storage?.getItem(KEY) === 'collapsed';
  } catch {
    // Storage can be blocked. The sidebar then starts open.
    return false;
  }
}

export function writeSidebarCollapsed(
  storage: Pick<Storage, 'setItem'> | undefined,
  isCollapsed: boolean,
): void {
  try {
    storage?.setItem(KEY, isCollapsed ? 'collapsed' : 'open');
  } catch {
    // The choice then lasts until the reload.
  }
}
