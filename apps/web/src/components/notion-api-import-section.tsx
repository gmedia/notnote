import { useEffect, useId, useRef, useState } from 'react';
import type { ReactElement } from 'react';
import type { ImportIssue } from '@notnote/notion-import';
import { databaseChanges } from '../database-changes.js';
import {
  createNotionProxySource,
  describeNotionApiError,
  parseNotionPageIdOrUrl,
} from '../import/notion-api-source.js';
import { defaultPageUrl } from '../import/runner.js';
import { NotionApiImportCancelledError, runNotionApiImport } from '../import/notion-api-runner.js';
import type { NotionApiImportResult } from '../import/notion-api-runner.js';

export interface NotionApiImportSectionProps {
  readonly workspaceId: string;
  readonly subject: string;
  readonly onImported: () => void;
  readonly fetchImpl?: typeof fetch;
}

interface Scoped<T> {
  readonly scope: string;
  readonly value: T;
}

type TestUi =
  | { readonly kind: 'idle' }
  | { readonly kind: 'testing' }
  | { readonly kind: 'connected'; readonly objectsVisible: number }
  | { readonly kind: 'error'; readonly message: string };

type RunUi =
  | { readonly kind: 'idle' }
  | { readonly kind: 'running'; readonly message: string; readonly step: string }
  | { readonly kind: 'done'; readonly summary: NotionApiImportResult }
  | { readonly kind: 'cancelled' }
  | { readonly kind: 'error'; readonly message: string };

const IDLE_TEST: TestUi = { kind: 'idle' };
const IDLE_RUN: RunUi = { kind: 'idle' };
const MAX_SHOWN_ISSUES = 20;

function messageOf(error: unknown): string {
  if (error instanceof Error && error.message !== '') return error.message;
  return 'The Notion request failed.';
}

function formatIssue(issue: ImportIssue): string {
  const id = issue.id === null ? '' : ` ${issue.id}`;
  const part = issue.part === null ? '' : ` (${issue.part})`;
  return `${issue.step}${id}${part}: ${issue.reason}`;
}

/**
 * Imports pages and databases from the Notion API through the NotNote proxy.
 *
 * The integration token lives only in this component's state for the current workspace and user.
 * It is never written to storage and never rendered in a status or error message.
 */
export function NotionApiImportSection(props: NotionApiImportSectionProps): ReactElement {
  const { workspaceId, subject, onImported, fetchImpl } = props;
  const identity = JSON.stringify([workspaceId, subject]);
  const tokenInputId = useId();
  const tokenHintId = useId();
  const rootInputId = useId();
  const rootHintId = useId();

  const [tokenState, setTokenState] = useState<Scoped<string>>({ scope: identity, value: '' });
  const [rootState, setRootState] = useState<Scoped<string>>({ scope: identity, value: '' });
  const [testUi, setTestUi] = useState<Scoped<TestUi>>({ scope: identity, value: IDLE_TEST });
  const [runUi, setRunUi] = useState<Scoped<RunUi>>({ scope: identity, value: IDLE_RUN });

  const mountedRef = useRef(true);
  const testSeqRef = useRef(0);
  const runSeqRef = useRef(0);
  const runRunningRef = useRef(false);
  const runAbortRef = useRef<AbortController | null>(null);

  const token = tokenState.scope === identity ? tokenState.value : '';
  const rootInput = rootState.scope === identity ? rootState.value : '';
  const testState: TestUi = testUi.scope === identity ? testUi.value : IDLE_TEST;
  const runState: RunUi = runUi.scope === identity ? runUi.value : IDLE_RUN;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      testSeqRef.current += 1;
      runSeqRef.current += 1;
      runRunningRef.current = false;
      runAbortRef.current?.abort();
      runAbortRef.current = null;
    };
  }, []);

  useEffect(() => {
    testSeqRef.current += 1;
    runSeqRef.current += 1;
    runRunningRef.current = false;
    runAbortRef.current?.abort();
    runAbortRef.current = null;
    setTokenState({ scope: identity, value: '' });
    setRootState({ scope: identity, value: '' });
    setTestUi({ scope: identity, value: IDLE_TEST });
    setRunUi({ scope: identity, value: IDLE_RUN });
  }, [identity]);

  const changeToken = (value: string): void => {
    setTokenState({ scope: identity, value });
    testSeqRef.current += 1;
    setTestUi({ scope: identity, value: IDLE_TEST });
    if (!runRunningRef.current) setRunUi({ scope: identity, value: IDLE_RUN });
  };

  const changeRoot = (value: string): void => {
    setRootState({ scope: identity, value });
    testSeqRef.current += 1;
    setTestUi({ scope: identity, value: IDLE_TEST });
    if (!runRunningRef.current) setRunUi({ scope: identity, value: IDLE_RUN });
  };

  const handleTest = async (): Promise<void> => {
    const trimmed = token.trim();
    if (
      !mountedRef.current ||
      trimmed === '' ||
      testState.kind === 'testing' ||
      runState.kind === 'running'
    ) {
      return;
    }
    const scope = identity;
    let rootPageId: string | undefined;
    try {
      rootPageId = rootInput.trim() === '' ? undefined : parseNotionPageIdOrUrl(rootInput);
    } catch (error) {
      setTestUi({ scope, value: { kind: 'error', message: messageOf(error) } });
      return;
    }
    const seq = testSeqRef.current + 1;
    testSeqRef.current = seq;
    setTestUi({ scope, value: { kind: 'testing' } });
    try {
      const source = createNotionProxySource({
        workspaceId,
        subject,
        token: trimmed,
        ...(rootPageId === undefined ? {} : { rootPageId }),
        ...(fetchImpl === undefined ? {} : { fetchImpl }),
      });
      const found = await source.search({ pageSize: 1, maxPages: 1 });
      if (!mountedRef.current || testSeqRef.current !== seq) return;
      setTestUi({ scope, value: { kind: 'connected', objectsVisible: found.length } });
    } catch (error) {
      if (!mountedRef.current || testSeqRef.current !== seq) return;
      setTestUi({ scope, value: { kind: 'error', message: describeNotionApiError(error) } });
    }
  };

  const handleImport = async (): Promise<void> => {
    const trimmed = token.trim();
    if (
      !mountedRef.current ||
      trimmed === '' ||
      testState.kind === 'testing' ||
      runRunningRef.current
    ) {
      return;
    }
    const scope = identity;
    let rootPageId: string | undefined;
    try {
      rootPageId = rootInput.trim() === '' ? undefined : parseNotionPageIdOrUrl(rootInput);
    } catch (error) {
      setRunUi({ scope, value: { kind: 'error', message: messageOf(error) } });
      return;
    }
    const seq = runSeqRef.current + 1;
    runSeqRef.current = seq;
    runRunningRef.current = true;
    const controller = new AbortController();
    runAbortRef.current = controller;
    const isCurrent = (): boolean => mountedRef.current && runSeqRef.current === seq;

    setRunUi({
      scope,
      value: { kind: 'running', message: 'Starting import...', step: 'inventory' },
    });
    try {
      const summary = await runNotionApiImport({
        workspaceId,
        subject,
        token: trimmed,
        ...(rootPageId === undefined ? {} : { rootPageId }),
        signal: controller.signal,
        ...(fetchImpl === undefined ? {} : { fetchImpl }),
        onProgress: (progress) => {
          if (isCurrent() && !controller.signal.aborted) {
            setRunUi({
              scope,
              value: { kind: 'running', message: progress.message, step: progress.step },
            });
          }
        },
      });
      if (!isCurrent()) return;
      setRunUi({ scope, value: { kind: 'done', summary } });
      onImported();
      if (summary.counts.databasesCreated > 0) {
        databaseChanges.requestListRefresh({ workspaceId, subject });
      }
    } catch (error) {
      if (!isCurrent()) return;
      if (error instanceof NotionApiImportCancelledError || controller.signal.aborted) {
        setRunUi({ scope, value: { kind: 'cancelled' } });
        return;
      }
      setRunUi({ scope, value: { kind: 'error', message: describeNotionApiError(error) } });
    } finally {
      if (runSeqRef.current === seq) {
        runRunningRef.current = false;
        runAbortRef.current = null;
      }
    }
  };

  const handleCancel = (): void => {
    if (!runRunningRef.current) return;
    runAbortRef.current?.abort();
    setRunUi({
      scope: identity,
      value: { kind: 'running', message: 'Cancelling...', step: 'cancel' },
    });
  };

  const runBusy = runState.kind === 'running';
  const testBusy = testState.kind === 'testing';
  const controlsDisabled = token.trim() === '' || runBusy || testBusy;
  const testText =
    testState.kind === 'testing'
      ? 'Testing connection...'
      : testState.kind === 'connected'
        ? `Connected — ${String(testState.objectsVisible)} ${
            testState.objectsVisible === 1 ? 'object' : 'objects'
          } visible`
        : testState.kind === 'error'
          ? 'Connection failed'
          : '';
  const runStatusText =
    runState.kind === 'running'
      ? runState.message
      : runState.kind === 'done'
        ? 'Import finished'
        : runState.kind === 'cancelled'
          ? 'Import cancelled'
          : runState.kind === 'error'
            ? 'Import failed'
            : '';
  const summary = runState.kind === 'done' ? runState.summary : null;

  return (
    <section
      aria-label="Import from Notion (API)"
      className="nn-notion-import"
      data-testid="notion-api-section"
    >
      <h4>Import from Notion (API)</h4>
      <p className="nn-muted nn-notion-import-hint">
        Create an internal integration in Notion, copy its token, and share the pages you want to
        import with the integration. The token stays in this form and is sent only through this
        Notion proxy.
      </p>
      <div className="nn-field">
        <label htmlFor={tokenInputId}>Notion integration token</label>
        <input
          id={tokenInputId}
          type="password"
          autoComplete="off"
          spellCheck={false}
          className="nn-input"
          data-testid="notion-api-token"
          aria-describedby={tokenHintId}
          value={token}
          disabled={runBusy || testBusy}
          onChange={(event) => changeToken(event.currentTarget.value)}
        />
        <p id={tokenHintId} className="nn-muted nn-notion-import-hint">
          Create an internal integration in Notion, then share the pages or workspace with it. The
          token is not saved in this browser.
        </p>
      </div>
      <div className="nn-field">
        <label htmlFor={rootInputId}>Page link or ID (optional)</label>
        <input
          id={rootInputId}
          type="text"
          autoComplete="off"
          spellCheck={false}
          className="nn-input"
          data-testid="notion-api-root"
          aria-describedby={rootHintId}
          value={rootInput}
          disabled={runBusy || testBusy}
          onChange={(event) => changeRoot(event.currentTarget.value)}
        />
        <p id={rootHintId} className="nn-muted nn-notion-import-hint">
          Leave empty to import everything shared with the integration.
        </p>
      </div>
      <div className="nn-field-row">
        <button
          type="button"
          className="nn-button"
          data-testid="notion-api-test-button"
          disabled={controlsDisabled}
          onClick={() => void handleTest()}
        >
          Test connection
        </button>
        <button
          type="button"
          className="nn-button nn-button-primary"
          data-testid="notion-api-import-button"
          disabled={controlsDisabled}
          onClick={() => void handleImport()}
        >
          Import
        </button>
        {runBusy ? (
          <button
            type="button"
            className="nn-button"
            data-testid="notion-api-cancel-button"
            disabled={runState.step === 'cancel'}
            onClick={handleCancel}
          >
            Cancel
          </button>
        ) : null}
      </div>
      <div data-testid="notion-api-test-status" role="status" data-state={testState.kind}>
        {testText}
      </div>
      {testState.kind === 'error' ? (
        <div role="alert" data-testid="notion-api-test-error">
          {testState.message}
        </div>
      ) : null}
      <div data-testid="notion-api-status" role="status" data-state={runState.kind}>
        {runStatusText}
      </div>
      {runState.kind === 'error' ? (
        <div role="alert" data-testid="notion-api-error">
          {runState.message}
        </div>
      ) : null}
      {summary !== null ? (
        <div className="nn-notion-result" data-testid="notion-api-summary">
          <dl className="nn-notion-counts">
            <dt>Pages imported</dt>
            <dd data-testid="notion-api-pages-imported">
              {`${String(summary.result.report.pagesImported)} of ${String(summary.result.report.pagesTotal)}`}
            </dd>
            <dt>Native blocks</dt>
            <dd data-testid="notion-api-blocks-native">
              {`${String(summary.result.report.blocksNative)} of ${String(summary.result.report.blocksTotal)}`}
            </dd>
            <dt>Placeholder blocks</dt>
            <dd data-testid="notion-api-blocks-placeholder">
              {String(summary.result.report.blocksPlaceholder)}
            </dd>
            <dt>Links resolved</dt>
            <dd data-testid="notion-api-links-resolved">
              {`${String(summary.result.report.linksResolved)} of ${String(summary.result.report.linksTotal)}`}
            </dd>
            <dt>Relations valid</dt>
            <dd data-testid="notion-api-relations-valid">
              {`${String(summary.result.report.relationsValid)} of ${String(summary.result.report.relationsTotal)}`}
            </dd>
            <dt>Unsupported items</dt>
            <dd data-testid="notion-api-unsupported-count">
              {String(summary.result.report.unsupported.length)}
            </dd>
          </dl>
          {summary.firstPageId !== null ? (
            <div className="nn-field-row">
              <a
                className="nn-button"
                data-testid="notion-api-open-page"
                href={defaultPageUrl(summary.firstPageId)}
              >
                Open imported page
              </a>
            </div>
          ) : null}
          {summary.result.issues.length > 0 ? (
            <div className="nn-notion-warnings" data-testid="notion-api-issues">
              <p>Issues ({summary.result.issues.length})</p>
              <ul>
                {summary.result.issues.slice(0, MAX_SHOWN_ISSUES).map((issue, index) => (
                  <li key={`${String(index)}:${issue.step}:${issue.id ?? ''}:${issue.part ?? ''}`}>
                    {formatIssue(issue)}
                  </li>
                ))}
              </ul>
              {summary.result.issues.length > MAX_SHOWN_ISSUES ? (
                <p className="nn-muted" data-testid="notion-api-issues-more">
                  + {summary.result.issues.length - MAX_SHOWN_ISSUES} more
                </p>
              ) : null}
            </div>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}
