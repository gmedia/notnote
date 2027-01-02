import { useEffect, useId, useMemo, useRef, useState } from 'react';
import type { ReactElement } from 'react';
import { formatRequestError } from '../api.js';
import { databaseChanges } from '../database-changes.js';
import { createHttpImportClient } from '../import-client.js';
import type { SyntheticImportResponse } from '../import-client.js';
import { collectExportFiles } from '../import/input-files.js';
import { defaultPageUrl, runNotionExportImport } from '../import/runner.js';
import type { NotionExportImportLimits, NotionExportImportSummary } from '../import/runner.js';
import { NotionApiImportSection } from './notion-api-import-section.js';

export interface ImportPanelProps {
  readonly workspaceId: string;
  readonly subject: string;
  readonly onImported: () => void;
  readonly fetchImpl?: typeof fetch;
  readonly limits?: NotionExportImportLimits;
}

type ImportStatus = 'idle' | 'loading' | 'success' | 'error';

type ExportUi =
  | { readonly kind: 'idle' }
  | { readonly kind: 'running'; readonly progress: string }
  | { readonly kind: 'done'; readonly summary: NotionExportImportSummary }
  | { readonly kind: 'error'; readonly message: string };

const MAX_SHOWN_WARNINGS = 20;

function errorMessageOf(error: unknown): string {
  if (error instanceof Error && error.message !== '') return error.message;
  return formatRequestError(error);
}

function FidelityReportView({
  result,
}: {
  readonly result: SyntheticImportResponse;
}): ReactElement {
  const { report, metrics } = result;
  return (
    <section aria-label="Import fidelity report" data-testid="import-fidelity-report">
      <h3>Import fidelity report</h3>
      <dl>
        <dt>Pages total</dt>
        <dd data-testid="fidelity-pagesTotal">{String(report.pagesTotal)}</dd>
        <dt>Pages imported</dt>
        <dd data-testid="fidelity-pagesImported">{String(report.pagesImported)}</dd>
        <dt>Blocks total</dt>
        <dd data-testid="fidelity-blocksTotal">{String(report.blocksTotal)}</dd>
        <dt>Native blocks</dt>
        <dd data-testid="fidelity-blocksNative">{String(report.blocksNative)}</dd>
        <dt>Placeholder blocks</dt>
        <dd data-testid="fidelity-blocksPlaceholder">{String(report.blocksPlaceholder)}</dd>
        <dt>Links total</dt>
        <dd data-testid="fidelity-linksTotal">{String(report.linksTotal)}</dd>
        <dt>Links resolved</dt>
        <dd data-testid="fidelity-linksResolved">{String(report.linksResolved)}</dd>
        <dt>Relations total</dt>
        <dd data-testid="fidelity-relationsTotal">{String(report.relationsTotal)}</dd>
        <dt>Valid relations</dt>
        <dd data-testid="fidelity-relationsValid">{String(report.relationsValid)}</dd>
        <dt>Page coverage</dt>
        <dd data-testid="fidelity-pageCoverage">{String(metrics.pageCoverage)}</dd>
        <dt>Native block coverage</dt>
        <dd data-testid="fidelity-nativeBlockCoverage">{String(metrics.nativeBlockCoverage)}</dd>
        <dt>Placeholder rate</dt>
        <dd data-testid="fidelity-placeholderRate">{String(metrics.placeholderRate)}</dd>
        <dt>Link resolution</dt>
        <dd data-testid="fidelity-linkResolution">{String(metrics.linkResolution)}</dd>
        <dt>Relation integrity</dt>
        <dd data-testid="fidelity-relationIntegrity">{String(metrics.relationIntegrity)}</dd>
      </dl>
      <h4>Unsupported blocks</h4>
      <ul data-testid="fidelity-unsupported">
        {report.unsupported.length === 0 ? (
          <li>none</li>
        ) : (
          report.unsupported.map((item) => <li key={item}>{item}</li>)
        )}
      </ul>
      <p>
        Generated at: <span data-testid="fidelity-generated-at">{report.generatedAt}</span>
      </p>
    </section>
  );
}

export function ImportPanel({
  workspaceId,
  subject,
  onImported,
  fetchImpl,
  limits,
}: ImportPanelProps): ReactElement {
  const client = useMemo(() => createHttpImportClient({ subject }), [subject]);
  const [status, setStatus] = useState<ImportStatus>('idle');
  const [reportState, setReportState] = useState<SyntheticImportResponse | null>(null);
  const [errorMessage, setErrorMessage] = useState('');
  const identity = JSON.stringify([workspaceId, subject]);
  const fileInputId = useId();
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [selectedFiles, setSelectedFiles] = useState<readonly File[]>([]);
  const [exportUi, setExportUi] = useState<{ readonly scope: string; readonly value: ExportUi }>({
    scope: identity,
    value: { kind: 'idle' },
  });

  const mountedRef = useRef(true);
  const requestSeqRef = useRef(0);
  const exportSeqRef = useRef(0);
  const exportRunningRef = useRef(false);
  const exportAbortRef = useRef<AbortController | null>(null);
  const loading = status === 'loading';
  const exportState: ExportUi = exportUi.scope === identity ? exportUi.value : { kind: 'idle' };
  const exportBusy = exportState.kind === 'running';

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      requestSeqRef.current += 1;
      exportSeqRef.current += 1;
      exportRunningRef.current = false;
      exportAbortRef.current?.abort();
    };
  }, []);

  useEffect(() => {
    requestSeqRef.current += 1;
    setStatus('idle');
    setReportState(null);
    setErrorMessage('');
  }, [workspaceId, client]);

  useEffect(() => {
    exportSeqRef.current += 1;
    exportRunningRef.current = false;
    exportAbortRef.current?.abort();
    exportAbortRef.current = null;
    setSelectedFiles([]);
    setExportUi({ scope: identity, value: { kind: 'idle' } });
    if (fileInputRef.current !== null) fileInputRef.current.value = '';
  }, [identity]);

  const handleImport = async (): Promise<void> => {
    if (!mountedRef.current || loading || exportRunningRef.current) return;
    const seq = requestSeqRef.current + 1;
    requestSeqRef.current = seq;
    setStatus('loading');
    setReportState(null);
    setErrorMessage('');
    let response: SyntheticImportResponse;
    try {
      response = await client.importSample(workspaceId);
    } catch (error) {
      if (!mountedRef.current || requestSeqRef.current !== seq) return;
      setErrorMessage(
        error instanceof Error && error.message !== '' ? error.message : formatRequestError(error),
      );
      setStatus('error');
      return;
    }
    if (!mountedRef.current || requestSeqRef.current !== seq) return;
    setReportState(response);
    setStatus('success');
    onImported();
  };

  const handleExportImport = async (): Promise<void> => {
    if (!mountedRef.current || exportRunningRef.current || loading) return;
    const seq = exportSeqRef.current + 1;
    exportSeqRef.current = seq;
    exportRunningRef.current = true;
    const controller = new AbortController();
    exportAbortRef.current = controller;
    const scope = identity;
    const isCurrent = (): boolean =>
      mountedRef.current && exportSeqRef.current === seq && !controller.signal.aborted;

    setExportUi({ scope, value: { kind: 'running', progress: 'Reading export files...' } });
    try {
      const files = await collectExportFiles(selectedFiles);
      if (!isCurrent()) return;
      const summary = await runNotionExportImport({
        workspaceId,
        subject,
        files,
        signal: controller.signal,
        ...(limits !== undefined ? { limits } : {}),
        ...(fetchImpl !== undefined ? { fetchImpl } : {}),
        onProgress: (progress) => {
          if (isCurrent()) setExportUi({ scope, value: { kind: 'running', progress } });
        },
      });
      if (!isCurrent()) return;
      if (summary.databasesCreated > 0) {
        databaseChanges.requestListRefresh({ workspaceId, subject });
      }
      setExportUi({ scope, value: { kind: 'done', summary } });
      onImported();
    } catch (error) {
      if (!isCurrent()) return;
      setExportUi({ scope, value: { kind: 'error', message: errorMessageOf(error) } });
    } finally {
      if (exportSeqRef.current === seq) {
        exportRunningRef.current = false;
        exportAbortRef.current = null;
      }
    }
  };

  const statusText =
    exportState.kind === 'running'
      ? exportState.progress
      : exportState.kind === 'done'
        ? 'Import finished'
        : exportState.kind === 'error'
          ? 'Import failed'
          : '';
  const firstOpenPageId =
    exportState.kind === 'done'
      ? (exportState.summary.firstTopLevelPageId ?? exportState.summary.firstPageId)
      : null;

  return (
    <section aria-label="Import Notion">
      <NotionApiImportSection
        workspaceId={workspaceId}
        subject={subject}
        onImported={onImported}
        {...(fetchImpl !== undefined ? { fetchImpl } : {})}
      />
      <section
        aria-label="Import a Notion export (Markdown and CSV)"
        className="nn-notion-import"
        data-testid="notion-export-section"
      >
        <h4>Import a Notion export (Markdown and CSV)</h4>
        <p className="nn-muted nn-notion-import-hint">
          In Notion, open Settings → Export all workspace content → Markdown &amp; CSV and download
          the zip, or choose loose .md and .csv files. Pages, databases, rows and links are imported
          into this workspace, and attachments inside a zip are uploaded into the pages that use
          them when the server stores files.
        </p>
        <div className="nn-field">
          <label htmlFor={fileInputId}>Notion export files (.zip, .md or .csv)</label>
          <input
            ref={fileInputRef}
            id={fileInputId}
            type="file"
            accept=".zip,.md,.csv"
            multiple
            className="nn-input"
            data-testid="notion-export-file-input"
            disabled={exportBusy || loading}
            onChange={(event) => {
              const files = Array.from(event.currentTarget.files ?? []);
              setSelectedFiles(files);
              if (exportUi.value.kind !== 'idle') {
                setExportUi({ scope: identity, value: { kind: 'idle' } });
              }
            }}
          />
        </div>
        {selectedFiles.length > 0 ? (
          <p className="nn-muted" data-testid="notion-export-selection">
            {selectedFiles.length === 1
              ? `Selected: ${selectedFiles[0]?.name ?? ''}`
              : `${selectedFiles.length} files selected`}
          </p>
        ) : null}
        <div className="nn-field-row">
          <button
            type="button"
            className="nn-button nn-button-primary"
            data-testid="notion-export-import-button"
            disabled={exportBusy || loading}
            onClick={() => void handleExportImport()}
          >
            Import
          </button>
        </div>
        <div data-testid="notion-export-status" role="status" data-state={exportState.kind}>
          {statusText}
        </div>
        {exportState.kind === 'error' ? (
          <div role="alert" data-testid="notion-export-error">
            {exportState.message}
          </div>
        ) : null}
        {exportState.kind === 'done' ? (
          <div className="nn-notion-result" data-testid="notion-export-summary">
            <dl className="nn-notion-counts">
              <dt>Pages created</dt>
              <dd data-testid="notion-export-pages-created">{exportState.summary.pagesCreated}</dd>
              <dt>Databases created</dt>
              <dd data-testid="notion-export-databases-created">
                {exportState.summary.databasesCreated}
              </dd>
              <dt>Rows created</dt>
              <dd data-testid="notion-export-rows-created">{exportState.summary.rowsCreated}</dd>
              <dt>Files uploaded</dt>
              <dd data-testid="notion-export-files-uploaded">
                {exportState.summary.filesUploaded}
              </dd>
              <dt>Files skipped</dt>
              <dd data-testid="notion-export-files-skipped">{exportState.summary.filesSkipped}</dd>
            </dl>
            {firstOpenPageId !== null ? (
              <div className="nn-field-row">
                <a
                  className="nn-button"
                  data-testid="notion-export-open-page"
                  href={defaultPageUrl(firstOpenPageId)}
                >
                  Open imported page
                </a>
              </div>
            ) : null}
            {exportState.summary.warnings.length > 0 ? (
              <div className="nn-notion-warnings" data-testid="notion-export-warnings">
                <p>Warnings and losses ({exportState.summary.warnings.length})</p>
                <ul>
                  {exportState.summary.warnings
                    .slice(0, MAX_SHOWN_WARNINGS)
                    .map((warning, index) => (
                      <li key={`${index}:${warning.slice(0, 40)}`}>{warning}</li>
                    ))}
                </ul>
                {exportState.summary.warnings.length > MAX_SHOWN_WARNINGS ? (
                  <p className="nn-muted" data-testid="notion-export-warnings-more">
                    + {exportState.summary.warnings.length - MAX_SHOWN_WARNINGS} more
                  </p>
                ) : null}
              </div>
            ) : null}
          </div>
        ) : null}
      </section>
      <div className="nn-sample-import">
        <h4>Import a sample report</h4>
        <button
          type="button"
          data-testid="import-sample-button"
          disabled={loading || exportBusy}
          onClick={() => void handleImport()}
        >
          Import sample page
        </button>
        <div data-testid="import-status" role="status" data-state={status}>
          {status === 'loading'
            ? 'Importing sample page...'
            : status === 'success'
              ? 'Sample page imported'
              : status === 'error'
                ? 'Import failed'
                : ''}
        </div>
        <p data-testid="import-unmigratable-notice">
          Notion cannot export the following data and it will not be migrated: page history,
          permissions, backlinks, notifications.
        </p>
        {status === 'error' ? (
          <div role="alert" data-testid="import-error">
            {errorMessage}
          </div>
        ) : null}
        {status === 'success' && reportState !== null ? (
          <FidelityReportView result={reportState} />
        ) : null}
      </div>
    </section>
  );
}
