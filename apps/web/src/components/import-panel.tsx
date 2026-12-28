import { useEffect, useMemo, useRef, useState } from 'react';
import type { ReactElement } from 'react';
import { formatRequestError } from '../api.js';
import { createHttpImportClient } from '../import-client.js';
import type { SyntheticImportResponse } from '../import-client.js';

export interface ImportPanelProps {
  readonly workspaceId: string;
  readonly subject: string;
  readonly onImported: () => void;
}

type ImportStatus = 'idle' | 'loading' | 'success' | 'error';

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

export function ImportPanel({ workspaceId, subject, onImported }: ImportPanelProps): ReactElement {
  const client = useMemo(() => createHttpImportClient({ subject }), [subject]);
  const [status, setStatus] = useState<ImportStatus>('idle');
  const [reportState, setReportState] = useState<SyntheticImportResponse | null>(null);
  const [errorMessage, setErrorMessage] = useState('');
  const mountedRef = useRef(true);
  const requestSeqRef = useRef(0);
  const loading = status === 'loading';

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      requestSeqRef.current += 1;
    };
  }, []);

  useEffect(() => {
    requestSeqRef.current += 1;
    setStatus('idle');
    setReportState(null);
    setErrorMessage('');
  }, [workspaceId, client]);

  const handleImport = async (): Promise<void> => {
    if (!mountedRef.current || loading) return;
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

  return (
    <section aria-label="Import Notion">
      <button
        type="button"
        data-testid="import-sample-button"
        disabled={loading}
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
    </section>
  );
}
