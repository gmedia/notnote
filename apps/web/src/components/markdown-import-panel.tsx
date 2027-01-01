import { useEffect, useId, useRef, useState } from 'react';
import type { ReactElement } from 'react';
import { readMarkdownInputs } from '../import/markdown-input.js';
import { runMarkdownImport } from '../import/markdown-runner.js';
import type { MarkdownImportFileResult, MarkdownImportSummary } from '../import/markdown-runner.js';
import { Icon } from './icons.js';

export interface MarkdownImportStartRequest {
  readonly id: number;
  readonly files: readonly File[];
}

export interface MarkdownImportPanelProps {
  readonly workspaceId: string;
  readonly subject: string;
  readonly openPage: { readonly id: string; readonly title: string } | null;
  readonly onImported: () => void;
  readonly onClose: () => void;
  readonly startRequest?: MarkdownImportStartRequest | null;
  readonly fetchImpl?: typeof fetch;
}

type RunState =
  | { readonly kind: 'idle' }
  | { readonly kind: 'running'; readonly progress: string }
  | { readonly kind: 'done'; readonly summary: MarkdownImportSummary }
  | { readonly kind: 'error'; readonly message: string };

type Destination = 'inside' | 'top';

function messageOf(error: unknown): string {
  return error instanceof Error && error.message !== '' ? error.message : 'Request failed';
}

function resultText(file: MarkdownImportFileResult): string {
  if (file.status === 'created') {
    const created = file.title === null ? 'Created page' : `Created page "${file.title}"`;
    return file.message === null ? `${created}.` : `${created}; ${file.message}`;
  }
  if (file.status === 'refused') return file.message ?? 'Refused.';
  if (file.status === 'failed') return file.message ?? 'Failed.';
  return file.message ?? 'Cancelled.';
}

function summaryText(summary: MarkdownImportSummary): string {
  if (summary.batchError !== null) return 'Import refused';
  const counts = `${summary.createdCount} created, ${summary.refusedCount} refused, ${summary.failedCount} failed`;
  if (summary.cancelled) {
    return `Import cancelled: ${counts}, ${summary.cancelledCount} cancelled.`;
  }
  return `Import finished: ${counts}.`;
}

function summaryState(summary: MarkdownImportSummary): string {
  if (summary.batchError !== null) return 'refused';
  return summary.cancelled ? 'cancelled' : 'done';
}

/**
 * A non-modal import panel, so the open page stays usable while files are imported.
 *
 * Files are validated before any page is created. Every file has its own line in the report and a
 * running import can be cancelled without removing pages that were already created.
 */
export function MarkdownImportPanel(props: MarkdownImportPanelProps): ReactElement {
  const { workspaceId, subject, openPage, startRequest, fetchImpl } = props;
  const destinationId = useId();
  const fileInputId = useId();
  const [destination, setDestination] = useState<Destination>(openPage === null ? 'top' : 'inside');
  const [runState, setRunState] = useState<RunState>({ kind: 'idle' });
  const [dragging, setDragging] = useState(false);
  const mountedRef = useRef(true);
  const runIdRef = useRef(0);
  const runningRef = useRef(false);
  const abortRef = useRef<AbortController | null>(null);
  const onImportedRef = useRef(props.onImported);
  onImportedRef.current = props.onImported;
  const servedStartRef = useRef<number | null>(null);
  const isRunning = runState.kind === 'running';

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      runIdRef.current += 1;
      runningRef.current = false;
      abortRef.current?.abort();
      abortRef.current = null;
    };
  }, []);

  useEffect(() => {
    if (openPage === null && destination === 'inside' && runState.kind !== 'running') {
      setDestination('top');
    }
  }, [openPage, destination, runState.kind]);

  const startImport = async (files: readonly File[]): Promise<void> => {
    if (runningRef.current || files.length === 0) return;
    const parentId = destination === 'inside' && openPage !== null ? openPage.id : null;
    const runId = runIdRef.current + 1;
    runIdRef.current = runId;
    runningRef.current = true;
    const controller = new AbortController();
    abortRef.current = controller;
    const isCurrent = (): boolean => mountedRef.current && runIdRef.current === runId;

    setRunState({ kind: 'running', progress: 'Reading files...' });
    try {
      const inputs = await readMarkdownInputs(files, controller.signal);
      if (!isCurrent()) return;
      const summary = await runMarkdownImport({
        workspaceId,
        subject,
        parentId,
        files: inputs,
        signal: controller.signal,
        ...(fetchImpl !== undefined ? { fetchImpl } : {}),
        onProgress: (message) => {
          if (isCurrent() && !controller.signal.aborted) {
            setRunState({ kind: 'running', progress: message });
          }
        },
      });
      if (!isCurrent()) return;
      setRunState({ kind: 'done', summary });
      if (summary.files.some((file) => file.pageId !== null)) onImportedRef.current();
    } catch (error) {
      if (!isCurrent()) return;
      setRunState({ kind: 'error', message: messageOf(error) });
    } finally {
      if (runIdRef.current === runId) {
        runningRef.current = false;
        abortRef.current = null;
      }
    }
  };

  useEffect(() => {
    if (startRequest === undefined || startRequest === null) return;
    if (servedStartRef.current === startRequest.id) return;
    servedStartRef.current = startRequest.id;
    void startImport(startRequest.files);
  }, [startRequest]);

  const cancel = (): void => {
    abortRef.current?.abort();
    if (mountedRef.current) setRunState({ kind: 'running', progress: 'Cancelling...' });
  };

  const summary = runState.kind === 'done' ? runState.summary : null;
  const alertMessage = summary?.batchError ?? (runState.kind === 'error' ? runState.message : null);
  const statusText =
    runState.kind === 'running'
      ? runState.progress
      : summary !== null
        ? summaryText(summary)
        : runState.kind === 'error'
          ? 'Import failed'
          : '';
  const statusState =
    runState.kind === 'done' && summary !== null ? summaryState(summary) : runState.kind;
  const selectedDestination = destination === 'inside' && openPage !== null ? 'inside' : 'top';

  return (
    <section
      className="nn-markdown-panel"
      role="region"
      aria-label="Import Markdown"
      data-testid="markdown-import-panel"
      onKeyDown={(event) => {
        if (event.key !== 'Escape' || isRunning || event.defaultPrevented) return;
        event.preventDefault();
        props.onClose();
      }}
    >
      <header className="nn-markdown-panel-header">
        <h2>Import Markdown</h2>
        <button
          type="button"
          className="nn-icon-button"
          aria-label="Close Markdown import"
          disabled={isRunning}
          onClick={props.onClose}
        >
          <Icon name="close" />
        </button>
      </header>
      <div className="nn-field">
        <label htmlFor={destinationId}>Place new pages</label>
        <select
          id={destinationId}
          className="nn-input"
          data-testid="markdown-import-destination"
          value={selectedDestination}
          disabled={isRunning}
          onChange={(event) => {
            setDestination(event.currentTarget.value === 'inside' ? 'inside' : 'top');
          }}
        >
          {openPage !== null ? (
            <option value="inside">{`Inside "${openPage.title}"`}</option>
          ) : null}
          <option value="top">At the top level</option>
        </select>
      </div>
      <div className="nn-field">
        <label htmlFor={fileInputId}>Markdown files (.md)</label>
        <input
          id={fileInputId}
          type="file"
          accept=".md"
          multiple
          className="nn-input"
          data-testid="markdown-import-file-input"
          disabled={isRunning}
          onChange={(event) => {
            const files = Array.from(event.currentTarget.files ?? []);
            event.currentTarget.value = '';
            if (files.length > 0) void startImport(files);
          }}
        />
      </div>
      <div
        className="nn-markdown-drop"
        data-dragging={dragging ? 'true' : undefined}
        data-testid="markdown-import-drop"
        onDragOver={(event) => {
          if (isRunning) return;
          if (event.dataTransfer.types.includes('Files')) {
            event.preventDefault();
            event.dataTransfer.dropEffect = 'copy';
            setDragging(true);
          }
        }}
        onDragLeave={() => setDragging(false)}
        onDrop={(event) => {
          event.preventDefault();
          setDragging(false);
          if (isRunning) return;
          const files = Array.from(event.dataTransfer.files);
          if (files.length > 0) void startImport(files);
        }}
      >
        Drop .md files here
      </div>
      <div className="nn-markdown-actions">
        {isRunning ? (
          <button
            type="button"
            className="nn-button"
            data-testid="markdown-import-cancel"
            onClick={cancel}
          >
            Cancel
          </button>
        ) : null}
        <span className="nn-muted">At most 50 files, 1 MB each, UTF-8 text.</span>
      </div>
      <div role="status" data-testid="markdown-import-status" data-state={statusState}>
        {statusText}
      </div>
      {alertMessage !== null ? (
        <div role="alert" data-testid="markdown-import-error">
          {alertMessage}
        </div>
      ) : null}
      {summary !== null && summary.files.length > 0 ? (
        <ul
          className="nn-markdown-results"
          aria-label="Import results"
          data-testid="markdown-import-results"
        >
          {summary.files.map((file, index) => (
            <li
              key={`${index}:${file.name}`}
              className="nn-markdown-result"
              data-status={file.status}
              data-testid="markdown-import-result"
              data-file={file.name}
              {...(file.pageId === null ? {} : { 'data-page-id': file.pageId })}
            >
              <strong>{file.name}</strong>
              <span>{` — ${resultText(file)}`}</span>
              {file.unsupported.length > 0 ? (
                <div className="nn-markdown-unsupported">
                  <p>Not kept:</p>
                  <ul>
                    {file.unsupported.map((item) => (
                      <li key={item.kind}>{`${item.kind} (${item.count})`}</li>
                    ))}
                  </ul>
                </div>
              ) : null}
            </li>
          ))}
        </ul>
      ) : null}
    </section>
  );
}
