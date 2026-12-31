import { createElement as h } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { PageBreadcrumbs } from '../src/components/page-breadcrumbs.js';
import type { BreadcrumbItem } from '../src/breadcrumbs-client.js';

const ancestors: readonly BreadcrumbItem[] = [
  { id: 'root-1', title: 'Root A', parentId: null, kind: 'page' },
  { id: 'parent-1', title: 'Parent B', parentId: 'root-1', kind: 'page' },
];

function renderBreadcrumbs(overrides: Partial<Parameters<typeof PageBreadcrumbs>[0]> = {}): string {
  return renderToStaticMarkup(
    h(PageBreadcrumbs, {
      ancestors,
      currentTitle: 'Current C',
      status: 'ready',
      errorMessage: null,
      onSelectAncestor: () => {},
      ...overrides,
    }),
  );
}

describe('PageBreadcrumbs', () => {
  it('renders ancestor buttons in order followed by the current page', () => {
    const html = renderBreadcrumbs();
    expect(html).toContain(
      '<nav aria-label="Breadcrumbs" data-testid="page-breadcrumbs" data-state="ready">',
    );
    expect(html).toContain(
      '<button type="button" data-testid="breadcrumb-ancestor" data-page-id="root-1">Root A</button>',
    );
    expect(html).toContain(
      '<button type="button" data-testid="breadcrumb-ancestor" data-page-id="parent-1">Parent B</button>',
    );
    expect(html.indexOf('Root A')).toBeGreaterThan(-1);
    expect(html.indexOf('Root A')).toBeLessThan(html.indexOf('Parent B'));
    expect(html.indexOf('Parent B')).toBeLessThan(html.indexOf('Current C'));
    expect(html).toContain(
      '<li aria-current="page" data-testid="breadcrumb-current">Current C</li>',
    );
    expect(html.split('data-testid="breadcrumb-ancestor"').length - 1).toBe(2);
  });

  it('starts with the database of a row', () => {
    const html = renderBreadcrumbs({
      ancestors: [],
      database: { title: 'Tasks', onOpen: () => {} },
    });
    expect(html).toContain(
      '<button type="button" data-testid="breadcrumb-database">Tasks</button>',
    );
    expect(html.indexOf('Tasks')).toBeLessThan(html.indexOf('Current C'));
  });

  it('renders loading state without any stale ancestor buttons', () => {
    const html = renderBreadcrumbs({ status: 'loading' });
    expect(html).toContain('data-state="loading"');
    expect(html).toContain('data-testid="breadcrumbs-loading"');
    expect(html).toContain('Loading breadcrumbs');
    expect(html).not.toContain('data-testid="breadcrumb-ancestor"');
    expect(html).not.toContain('Root A');
    expect(html).not.toContain('Current C');
  });

  it('renders error state with role alert and no fake trail', () => {
    const html = renderBreadcrumbs({
      status: 'error',
      errorMessage: 'Page not found',
    });
    expect(html).toContain('data-state="error"');
    expect(html).toContain('role="alert"');
    expect(html).toContain('data-testid="breadcrumbs-error"');
    expect(html).toContain('Page not found');
    expect(html).not.toContain('data-testid="breadcrumb-ancestor"');
    expect(html).not.toContain('Current C');
  });

  it('falls back to a generic error message when none is provided', () => {
    const html = renderBreadcrumbs({ status: 'error', errorMessage: null });
    expect(html).toContain('Could not load breadcrumbs');
  });

  it('labels untitled pages the same way the page tree does', () => {
    const html = renderBreadcrumbs({
      ancestors: [{ id: 'root-1', title: '', parentId: null, kind: 'page' }],
      currentTitle: '',
    });
    expect(html).toContain('data-page-id="root-1">Untitled</button>');
    expect(html).toContain(
      '<li aria-current="page" data-testid="breadcrumb-current">Untitled</li>',
    );
  });

  it('renders a root page with no ancestors without crashing', () => {
    const html = renderBreadcrumbs({ ancestors: [], currentTitle: 'Root only' });
    expect(html).toContain('data-testid="page-breadcrumbs"');
    expect(html).toContain('data-state="ready"');
    expect(html).toContain(
      '<li aria-current="page" data-testid="breadcrumb-current">Root only</li>',
    );
    expect(html).not.toContain('data-testid="breadcrumb-ancestor"');
  });
});
