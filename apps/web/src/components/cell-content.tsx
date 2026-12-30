import type { ReactElement } from 'react';
import { cellLink } from '../cell-value.js';
import { renderCellValue } from '../database-client.js';
import { Icon } from './editor/icons.js';

interface CellContentProps {
  readonly name: string;
  readonly type: string;
  readonly value: unknown;
}

/** A value that is not being edited. Only the icon opens a link, so a click on the cell edits. */
export function CellContent({ name, type, value }: CellContentProps): ReactElement {
  const text = renderCellValue(value);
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
