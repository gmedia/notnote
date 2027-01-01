import { formatComputedValue, formatRelationText } from './computed-values.js';
import { renderCellValue } from './database-client.js';
import type { NumberFormat } from './property-config.js';
import { isNumberFormat } from './property-config.js';

export function browserLocale(): string {
  if (typeof navigator !== 'undefined' && typeof navigator.language === 'string') {
    const language = navigator.language.trim();
    if (language !== '') return language;
  }
  return 'en-US';
}

function optionsFor(format: NumberFormat): Intl.NumberFormatOptions {
  switch (format) {
    case 'integer':
      return { maximumFractionDigits: 0 };
    case 'decimal2':
      return { minimumFractionDigits: 2, maximumFractionDigits: 2 };
    case 'percent':
      return { style: 'percent', maximumFractionDigits: 2 };
    case 'idr':
      return { style: 'currency', currency: 'IDR' };
    case 'usd':
      return { style: 'currency', currency: 'USD' };
    case 'eur':
      return { style: 'currency', currency: 'EUR' };
    case 'plain':
      return { maximumFractionDigits: 20, useGrouping: false };
  }
}

export function formatNumber(
  value: number,
  format: string | undefined,
  locale: string | undefined = undefined,
): string {
  if (!Number.isFinite(value)) return '';
  const chosen = isNumberFormat(format) ? format : 'plain';
  const language = locale === undefined || locale.trim() === '' ? browserLocale() : locale;
  try {
    return new Intl.NumberFormat(language, optionsFor(chosen)).format(value);
  } catch {
    return new Intl.NumberFormat('en-US', optionsFor(chosen)).format(value);
  }
}

export function formatCellValue(
  type: string,
  config: { readonly format?: unknown } | undefined,
  value: unknown,
  locale: string | undefined = undefined,
): string {
  if (type === 'number' && typeof value === 'number' && Number.isFinite(value)) {
    const format = typeof config?.format === 'string' ? config.format : undefined;
    return formatNumber(value, format, locale);
  }
  if (type === 'relation') return formatRelationText(value);
  if (
    type === 'rollup' ||
    type === 'formula' ||
    type === 'created_time' ||
    type === 'last_edited_time'
  ) {
    return formatComputedValue(type, value, locale).text;
  }
  return renderCellValue(value);
}
