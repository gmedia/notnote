import { useEffect, useState } from 'react';
import { NARROW_QUERY } from '../../use-sidebar.js';

/** The narrow layout: no room beside the text, and mostly a touch keyboard under it. */
export function useCompactScreen(): boolean {
  const read = (): boolean =>
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia(NARROW_QUERY).matches;
  const [isCompact, setCompact] = useState(read);
  useEffect(() => {
    if (typeof window.matchMedia !== 'function') return;
    const query = window.matchMedia(NARROW_QUERY);
    const sync = (): void => setCompact(query.matches);
    query.addEventListener('change', sync);
    return () => query.removeEventListener('change', sync);
  }, []);
  return isCompact;
}

/** How much of the window an on-screen keyboard covers, where the layout does not shrink for it. */
export function useKeyboardInset(): number {
  const [inset, setInset] = useState(0);
  useEffect(() => {
    const viewport = window.visualViewport;
    if (viewport === null || viewport === undefined) return;
    const sync = (): void =>
      setInset(Math.max(window.innerHeight - viewport.height - viewport.offsetTop, 0));
    sync();
    viewport.addEventListener('resize', sync);
    viewport.addEventListener('scroll', sync);
    return () => {
      viewport.removeEventListener('resize', sync);
      viewport.removeEventListener('scroll', sync);
    };
  }, []);
  return inset;
}
