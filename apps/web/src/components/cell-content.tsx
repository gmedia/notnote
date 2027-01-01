import type { ReactElement } from 'react';
import { cellLink } from '../cell-value.js';
import { renderCellValue } from '../database-client.js';
import type { DatabasePropertyConfigDto } from '../database-client.js';
import { formatNumber } from '../number-format.js';
import { isOptionType, optionLabelsFor } from '../property-config.js';
import { ComputedCell } from './computed-cell.js';
import { Icon } from './editor/icons.js';
import { OptionLabels } from './option-labels.js';
import { RelationCell } from './relation-cell.js';

interface CellContentProps {
  readonly name: string;
  readonly type: string;
  readonly value: unknown;
  readonly config?: DatabasePropertyConfigDto | undefined;
  readonly onOpenRelation?: ((dataSourceId: string, rowId: string) => void) | undefined;
}

/** A value that is not being edited. Only the icon opens a link, so a click on the cell edits. */
export function CellContent({
  name,
  type,
  value,
  config,
  onOpenRelation,
}: CellContentProps): ReactElement {
  if (type === 'relation') {
    return <RelationCell value={value} config={config} onOpen={onOpenRelation} />;
  }
  if (
    type === 'rollup' ||
    type === 'formula' ||
    type === 'created_time' ||
    type === 'last_edited_time'
  ) {
    return <ComputedCell type={type} value={value} config={config} />;
  }
  const text = renderCellValue(value);
  if (isOptionType(type)) {
    const labels = optionLabelsFor({ type, config }, value);
    if (labels.length > 0) return <OptionLabels labels={labels} />;
  }
  if (type === 'number' && typeof value === 'number' && Number.isFinite(value)) {
    return <>{formatNumber(value, config?.format)}</>;
  }
  if (type === 'checkbox') {
    return (
      <span
        role="checkbox"
        aria-checked={value === true}
        aria-label={name}
        className="nn-cell-check"
      >
        <span className="nn-cell-hidden">{text}</span>
      </span>
    );
  }
  const href = cellLink(type, value);
  if (href === null) return <>{text}</>;
  const isWeb = type === 'url';
  return (
    <>
      {text}
      <a
        className="nn-cell-link"
        href={href}
        tabIndex={-1}
        aria-label={`Open ${text}`}
        aria-keyshortcuts="Control+Enter"
        title="Open (Ctrl+Enter)"
        {...(isWeb ? { target: '_blank', rel: 'noopener noreferrer' } : {})}
      >
        <Icon name="link" />
      </a>
    </>
  );
}
