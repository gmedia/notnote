import { createElement as h } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { FilterValueInput } from '../src/components/filter-value-input.js';
import { MoreFiltersAndSorts } from '../src/components/more-filters-and-sorts.js';
import type { DatabasePropertyDto } from '../src/database-client.js';

const renderInput = (props: {
  readonly type: 'date' | 'created_time' | 'last_edited_time' | 'text';
  readonly op: string;
  readonly value: string;
}): string =>
  renderToStaticMarkup(
    h(FilterValueInput, {
      ...props,
      label: 'Filter value',
      id: 'filter-value',
      disabled: false,
      onChange: () => {},
    }),
  );

describe('relative date filter controls', () => {
  it('offers readable relative days beside a date input for date comparisons', () => {
    const html = renderInput({ type: 'date', op: 'gte', value: 'today' });
    expect(html).toContain('data-testid="relative-date-select"');
    expect(html).toContain('aria-label="Filter value relative date"');
    expect(html).toContain('<option value="today" selected="">Today</option>');
    expect(html).toContain('<option value="yesterday">Yesterday</option>');
    expect(html).toContain('<option value="tomorrow">Tomorrow</option>');
    expect(html).toContain('aria-label="Filter value"');
    expect(html).toContain('id="filter-value"');
    expect(html).toContain('type="date"');
    expect(html).not.toContain('value="today" type="date"');
  });

  it('offers every relative range for within on dates and time columns', () => {
    for (const type of ['date', 'created_time', 'last_edited_time'] as const) {
      const html = renderInput({ type, op: 'within', value: 'this_week' });
      expect(html).toContain('<select');
      expect(html).toContain('id="filter-value"');
      expect(html).toContain('<option value="this_week" selected="">This week</option>');
      expect(html).toContain('Past 30 days');
      expect(html).not.toContain('type="date"');
    }
  });

  it('keeps a date input for neq and does not offer relative values on text', () => {
    const dateHtml = renderInput({ type: 'date', op: 'neq', value: '' });
    expect(dateHtml).not.toContain('relative-date-select');
    expect(dateHtml).toContain('type="date"');
    const textHtml = renderInput({ type: 'text', op: 'eq', value: 'today' });
    expect(textHtml).not.toContain('relative-date-select');
    expect(textHtml).toContain('type="text"');
    expect(textHtml).toContain('value="today"');
  });

  it('offers relative controls in several filters and describes them readably', () => {
    const columns: readonly DatabasePropertyDto[] = [
      { name: 'Name', type: 'title', position: 0 },
      { name: 'Due', type: 'date', position: 1 },
    ];
    const lines = {
      filters: [
        { prop: 'Due', op: 'within', value: 'this_week' },
        { prop: 'Due', op: 'eq', value: 'today' },
      ],
      sorts: [],
    };
    const html = renderToStaticMarkup(
      h(MoreFiltersAndSorts, {
        columns,
        lines,
        active: lines,
        editable: true,
        locked: false,
        onChange: () => {},
        onApply: () => {},
        onClear: () => {},
      }),
    );
    expect(html).toContain('Due within This week');
    expect(html).toContain('Due equals Today');
    expect(html).toContain('aria-label="Value of filter 1"');
    expect(html).toContain('aria-label="Value of filter 2 relative date"');
    expect(html).toContain('<option value="this_week" selected="">This week</option>');
    expect(html).toContain('<option value="today" selected="">Today</option>');
  });
});
