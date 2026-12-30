import { useState } from 'react';
import { searchWithView, viewFromSearch } from './view-route.js';
import type { MainView } from './view-route.js';

export function useView(): readonly [MainView, (view: MainView) => void] {
  const [view, setView] = useState<MainView>(() =>
    typeof window === 'undefined' ? 'page' : viewFromSearch(window.location.search),
  );
  const show = (next: MainView): void => {
    setView(next);
    const url = new URL(window.location.href);
    url.search = searchWithView(url.search, next);
    window.history.replaceState(null, '', url.toString());
  };
  return [view, show];
}
