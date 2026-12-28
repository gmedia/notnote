import type { ReactElement } from 'react';
import type { BreadcrumbItem } from '../breadcrumbs-client.js';
import { pageDisplayTitle } from '../tree-model.js';

export interface PageBreadcrumbsProps {
  readonly ancestors: readonly BreadcrumbItem[];
  readonly currentTitle: string;
  readonly status: 'loading' | 'ready' | 'error';
  readonly errorMessage: string | null;
  readonly onSelectAncestor: (pageId: string) => void;
}

export function PageBreadcrumbs({
  ancestors,
  currentTitle,
  status,
  errorMessage,
  onSelectAncestor,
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
          {ancestors.map((ancestor) => (
            <li key={ancestor.id}>
              <button
                type="button"
                data-testid="breadcrumb-ancestor"
                data-page-id={ancestor.id}
                onClick={() => onSelectAncestor(ancestor.id)}
              >
                {pageDisplayTitle(ancestor.title)}
              </button>
              <span aria-hidden="true"> / </span>
            </li>
          ))}
          <li aria-current="page" data-testid="breadcrumb-current">
            {pageDisplayTitle(currentTitle)}
          </li>
        </ol>
      )}
    </nav>
  );
}
