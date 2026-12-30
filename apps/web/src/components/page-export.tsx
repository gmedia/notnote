import { useState } from 'react';
import type { ReactElement } from 'react';
import { downloadText } from '../csv-download.js';
import { FORMAT_LABELS, buildPageFile, exportStatusText } from '../page-export.js';
import type { PageExportFormat, PageExportSource } from '../page-export.js';

export interface PageExportProps {
  readonly title: string;
  /** Null until the content of the page is loaded. */
  readonly source: PageExportSource | null;
}

const FORMATS: readonly PageExportFormat[] = ['markdown', 'html'];

/** The file is built and downloaded within the click, so it is always from the page on screen. */
export function PageExport({ title, source }: PageExportProps): ReactElement {
  const [status, setStatus] = useState('');
  const [error, setError] = useState<string | null>(null);

  const handleExport = (format: PageExportFormat): void => {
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

  return (
    <div>
      {FORMATS.map((format) => (
        <button
          key={format}
          type="button"
          disabled={source === null}
          // Keeps the focus and the cursor in the text.
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => handleExport(format)}
        >
          Export as {FORMAT_LABELS[format]}
        </button>
      ))}
      <div role="status" data-testid="page-export-status">
        {status}
      </div>
      {error !== null ? (
        <div role="alert" data-testid="page-export-error">
          {`Export failed: ${error}`}
        </div>
      ) : null}
    </div>
  );
}
