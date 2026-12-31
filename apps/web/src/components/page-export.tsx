import { useState } from 'react';
import type { ReactElement, ReactNode } from 'react';
import { downloadText } from '../csv-download.js';
import { buildPageFile, exportStatusText } from '../page-export.js';
import type { PageExportFormat, PageExportSource } from '../page-export.js';
import { Icon } from './icons.js';

export const EXPORT_FORMATS: readonly PageExportFormat[] = ['markdown', 'html'];

export interface ExportControls {
  /** False until the content of the page is loaded. */
  readonly enabled: boolean;
  readonly exportAs: (format: PageExportFormat) => void;
}

export interface PageExportProps {
  readonly title: string;
  /** Null until the content of the page is loaded. */
  readonly source: PageExportSource | null;
  /** Renders what starts an export. The result of it stays here, after a menu has closed. */
  readonly children: (controls: ExportControls) => ReactNode;
}

/** The file is built and downloaded within the click, so it is always from the page on screen. */
export function PageExport({ title, source, children }: PageExportProps): ReactElement {
  const [status, setStatus] = useState('');
  const [error, setError] = useState<string | null>(null);

  const exportAs = (format: PageExportFormat): void => {
    if (source === null) return;
    setStatus('');
    setError(null);
    try {
      const file = buildPageFile(source, title, format);
      downloadText(file.name, file.content, file.mediaType);
      setStatus(exportStatusText(format, file.incomplete));
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unknown error');
    }
  };

  const dismiss = (): void => {
    setStatus('');
    setError(null);
  };

  return (
    <>
      {children({ enabled: source !== null, exportAs })}
      <div
        className="nn-export-notice"
        data-empty={status === '' && error === null ? '' : undefined}
      >
        <div role="status" data-testid="page-export-status">
          {status}
        </div>
        {error !== null ? (
          <div role="alert" data-testid="page-export-error">
            {`Export failed: ${error}`}
          </div>
        ) : null}
        {status !== '' || error !== null ? (
          <button
            type="button"
            className="nn-icon-button"
            aria-label="Dismiss export message"
            onClick={dismiss}
          >
            <Icon name="close" />
          </button>
        ) : null}
      </div>
    </>
  );
}
