import type { ReactElement } from 'react';
import type { BreadcrumbItem } from '../breadcrumbs-client.js';
import { pageDisplayTitle } from '../tree-model.js';

export interface PageBreadcrumbsProps {
  readonly ancestors: readonly BreadcrumbItem[];
  readonly currentTitle: string;
  readonly currentIcon?: string | null;
  readonly status: 'loading' | 'ready' | 'error';
  readonly errorMessage: string | null;
  readonly onSelectAncestor: (pageId: string) => void;
  /** The database of a row: the way back from its page. */
  readonly database?: { readonly title: string; readonly onOpen: () => void } | null;
}

function CrumbIcon({ icon }: { readonly icon: string | null | undefined }): ReactElement | null {
  return icon ? (
    <span className="nn-crumb-emoji" aria-hidden="true">
      {icon}
    </span>
  ) : null;
}

export function PageBreadcrumbs({
  ancestors,
  currentTitle,
  currentIcon = null,
  status,
  errorMessage,
  onSelectAncestor,
  database = null,
}: PageBreadcrumbsProps): ReactElement {
  return (
    <nav aria-label="Breadcrumbs" data-testid="page-breadcrumbs" data-state={status}>
      {status === 'loading' ? (
        <span data-testid="breadcrumbs-loading">Loading breadcrumbs</span>
      ) : status === 'error' ? (
        <span role="alert" data-testid="breadcrumbs-error">
          {errorMessage ?? 'Could not load breadcrumbs'}
        </span>
      ) : (
        <ol>
          {database !== null ? (
            <li>
              <button type="button" data-testid="breadcrumb-database" onClick={database.onOpen}>
                {pageDisplayTitle(database.title)}
              </button>
              <span aria-hidden="true"> / </span>
            </li>
          ) : null}
          {ancestors.map((ancestor) => (
            <li key={ancestor.id}>
              <button
                type="button"
                data-testid="breadcrumb-ancestor"
                data-page-id={ancestor.id}
                onClick={() => onSelectAncestor(ancestor.id)}
              >
                <CrumbIcon icon={ancestor.icon} />
                {pageDisplayTitle(ancestor.title)}
              </button>
              <span aria-hidden="true"> / </span>
            </li>
          ))}
          <li aria-current="page" data-testid="breadcrumb-current">
            <CrumbIcon icon={currentIcon} />
            {pageDisplayTitle(currentTitle)}
          </li>
        </ol>
      )}
    </nav>
  );
}
