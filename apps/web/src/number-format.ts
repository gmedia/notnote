import { formatComputedValue, formatRelationText } from './computed-values.js';
import type { FormattedValue } from './computed-values.js';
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

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function formatComputedCellValue(
  type: string,
  config: { readonly format?: unknown } | undefined,
  value: unknown,
  locale: string | undefined = undefined,
): FormattedValue {
  if (
    (type === 'formula' || type === 'rollup') &&
    isRecord(value) &&
    value['type'] === 'number' &&
    typeof value['value'] === 'number' &&
    Number.isFinite(value['value']) &&
    isNumberFormat(config?.format)
  ) {
    return { text: formatNumber(value['value'], config?.format, locale), reason: null };
  }
  return formatComputedValue(type, value, locale);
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
    return formatComputedCellValue(type, config, value, locale).text;
  }
  return renderCellValue(value);
}
