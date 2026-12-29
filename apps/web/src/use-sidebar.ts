import { useEffect, useState } from 'react';
import { readSidebarCollapsed, writeSidebarCollapsed } from './sidebar-preference.js';

export const NARROW_QUERY = '(max-width: 768px)';

export interface SidebarState {
  /** A narrow screen shows the sidebar as a drawer over the page. */
  readonly isDrawer: boolean;
  readonly isVisible: boolean;
  readonly show: () => void;
  readonly hide: () => void;
  /** After a choice in the drawer, so that the chosen content is seen. */
  readonly closeDrawer: () => void;
}

const storage = (): Storage | undefined =>
  typeof window === 'undefined' ? undefined : window.localStorage;

export function useSidebar(): SidebarState {
  const [isDrawer, setIsDrawer] = useState(
    () => typeof window !== 'undefined' && window.matchMedia(NARROW_QUERY).matches,
  );
  const [isCollapsed, setIsCollapsed] = useState(() => readSidebarCollapsed(storage()));
  const [isDrawerOpen, setIsDrawerOpen] = useState(false);

  useEffect(() => {
    const query = window.matchMedia(NARROW_QUERY);
    const sync = (): void => {
      setIsDrawer(query.matches);
      setIsDrawerOpen(false);
    };
    query.addEventListener('change', sync);
    return () => query.removeEventListener('change', sync);
  }, []);

  const setVisible = (isVisible: boolean): void => {
    if (isDrawer) {
      setIsDrawerOpen(isVisible);
      return;
    }
    setIsCollapsed(!isVisible);
    writeSidebarCollapsed(storage(), !isVisible);
  };

  return {
    isDrawer,
    isVisible: isDrawer ? isDrawerOpen : !isCollapsed,
    show: () => setVisible(true),
    hide: () => setVisible(false),
    closeDrawer: () => setIsDrawerOpen(false),
  };
}
