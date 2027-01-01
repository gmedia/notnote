import type { ReactElement } from 'react';
import type { FormulaPreview as FormulaPreviewData } from '../formula-preview.js';

export interface FormulaPreviewProps {
  readonly preview: FormulaPreviewData;
  readonly onClose?: (() => void) | undefined;
}

export function FormulaPreview({ preview, onClose }: FormulaPreviewProps): ReactElement {
  return (
    <section
      className="nn-formula-preview"
      aria-label="Formula preview"
      data-testid="formula-preview"
    >
      <div className="nn-formula-preview-head">
        <h3>{`Preview of ${preview.column}`}</h3>
        <span className="nn-formula-preview-note">
          {`First ${preview.rows.length} of ${preview.totalLoaded} loaded rows`}
        </span>
        {onClose === undefined ? null : (
          <button type="button" className="nn-quiet-button" onClick={onClose}>
            Close preview
          </button>
        )}
      </div>
      {preview.rows.length === 0 ? (
        <p className="nn-muted" data-testid="formula-preview-empty">
          No loaded rows to preview.
        </p>
      ) : (
        <ul className="nn-formula-preview-list">
          {preview.rows.map((row) => (
            <li
              key={row.rowId}
              className="nn-formula-preview-row"
              data-testid="formula-preview-row"
              data-row-id={row.rowId}
            >
              <span className="nn-formula-preview-label">{row.label}</span>
              <span
                className="nn-formula-preview-value"
                data-missing={row.reason === null ? undefined : 'true'}
                {...(row.reason === null ? {} : { title: row.reason, 'aria-label': row.reason })}
              >
                {row.text}
              </span>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
