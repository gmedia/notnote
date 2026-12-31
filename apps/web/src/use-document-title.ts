import { useEffect } from 'react';
import { pageDisplayTitle } from './tree-model.js';
import type { PageDto } from './types.js';

const APP_TITLE = 'NotNote';

/** The browser tab names the open page, with its icon. `null` while no page is shown. */
export function documentTitle(page: PageDto | null): string {
  if (page === null) return APP_TITLE;
  const icon = page.icon ?? null;
  return `${icon === null ? '' : `${icon} `}${pageDisplayTitle(page.title)} · ${APP_TITLE}`;
}

export function useDocumentTitle(page: PageDto | null): void {
  const title = documentTitle(page);
  useEffect(() => {
    document.title = title;
  }, [title]);
}
