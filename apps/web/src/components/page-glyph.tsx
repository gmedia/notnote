import type { ReactElement } from 'react';
import { Icon } from './icons.js';

/** The icon of a page, or the page symbol. Decoration only: the title next to it names the page. */
export function PageGlyph({ icon }: { readonly icon?: string | null | undefined }): ReactElement {
  return icon === undefined || icon === null ? (
    <Icon name="page" />
  ) : (
    <span className="nn-page-emoji" aria-hidden="true">
      {icon}
    </span>
  );
}
