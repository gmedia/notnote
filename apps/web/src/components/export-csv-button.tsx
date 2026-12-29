import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { ReactElement } from 'react';
import { formatRequestError } from '../api.js';
import { downloadCsv } from '../csv-download.js';
import { buildCsv, csvFileName } from '../csv-export.js';
import type { DatabaseRowsPage, RowsPageRequest } from '../database-client.js';
import { loadAllRows } from '../export-rows.js';

export interface ExportCsvButtonProps {
  readonly title: string;
  readonly columns: readonly string[];
  readonly loadPage: (page: RowsPageRequest) => Promise<DatabaseRowsPage>;
  /** While `false`, only a running export and its error are shown. */
  readonly visible: boolean;
  /** Set while a column is changed, because all pages of one file must use the same names. */
  readonly locked: boolean;
  readonly onRunningChange: (running: boolean) => void;
}

/** Mount it with a key per database, workspace and user: unmounting it cancels the export. */
export function ExportCsvButton({
  title,
  columns,
  loadPage,
  visible,
  locked,
  onRunningChange,
}: ExportCsvButtonProps): ReactElement {
  const [loadedCount, setLoadedCount] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const runRef = useRef<AbortController | null>(null);
  const running = loadedCount !== null;

  // A layout effect is cleaned up in the same commit that shows the other database.
  useLayoutEffect(() => () => runRef.current?.abort(), []);

  useEffect(() => onRunningChange(running), [running, onRunningChange]);

  const finish = (): void => {
    runRef.current = null;
    setLoadedCount(null);
  };

  const handleExport = async (): Promise<void> => {
    if (runRef.current !== null) return;
    const run = new AbortController();
    runRef.current = run;
    setError(null);
    setLoadedCount(0);
    try {
      const rows = await loadAllRows(loadPage, run.signal, setLoadedCount);
      if (rows === null) return;
      downloadCsv(csvFileName(title), buildCsv(columns, rows));
    } catch (err) {
      if (run.signal.aborted) return;
      setError(formatRequestError(err));
    }
    finish();
  };

  const handleCancel = (): void => {
    runRef.current?.abort();
    finish();
  };

  return (
    <div>
      {visible ? (
        <button type="button" disabled={running || locked} onClick={() => void handleExport()}>
          Export CSV
        </button>
      ) : null}
      {running ? (
        <>
          <span role="status" data-testid="export-progress">
            Exporting: {loadedCount} rows loaded
          </span>
          <button type="button" onClick={handleCancel}>
            Cancel export
          </button>
        </>
      ) : null}
      {error !== null ? (
        <div role="alert" data-testid="export-error">
          {`Export failed: ${error}`}
        </div>
      ) : null}
    </div>
  );
}
