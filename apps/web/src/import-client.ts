import type { ImportFidelityReport } from '@notnote/shared';
import { ApiClientError, isValidStubSubject } from './api.js';

export interface SyntheticImportMetrics {
  readonly pageCoverage: number;
  readonly nativeBlockCoverage: number;
  readonly placeholderRate: number;
  readonly linkResolution: number;
  readonly relationIntegrity: number;
}

export interface SyntheticImportResponse {
  readonly pageIds: string[];
  readonly report: ImportFidelityReport;
  readonly metrics: SyntheticImportMetrics;
  readonly unmigratable: readonly string[];
}

export interface HttpImportClientOptions {
  readonly baseUrl?: string;
  readonly subject: string;
  readonly fetchImpl?: typeof fetch;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function isString(value: unknown): value is string {
  return typeof value === 'string';
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(isString);
}

function parseReport(value: unknown): ImportFidelityReport | null {
  if (!isRecord(value)) return null;
  const {
    pagesTotal,
    pagesImported,
    blocksTotal,
    blocksNative,
    blocksPlaceholder,
    linksTotal,
    linksResolved,
    relationsTotal,
    relationsValid,
    unsupported,
    generatedAt,
  } = value;
  if (
    !isFiniteNumber(pagesTotal) ||
    !isFiniteNumber(pagesImported) ||
    !isFiniteNumber(blocksTotal) ||
    !isFiniteNumber(blocksNative) ||
    !isFiniteNumber(blocksPlaceholder) ||
    !isFiniteNumber(linksTotal) ||
    !isFiniteNumber(linksResolved) ||
    !isFiniteNumber(relationsTotal) ||
    !isFiniteNumber(relationsValid) ||
    !isStringArray(unsupported) ||
    !isString(generatedAt)
  ) {
    return null;
  }
  return {
    pagesTotal,
    pagesImported,
    blocksTotal,
    blocksNative,
    blocksPlaceholder,
    linksTotal,
    linksResolved,
    relationsTotal,
    relationsValid,
    unsupported: [...unsupported],
    generatedAt,
  };
}

function parseMetrics(value: unknown): SyntheticImportMetrics | null {
  if (!isRecord(value)) return null;
  const { pageCoverage, nativeBlockCoverage, placeholderRate, linkResolution, relationIntegrity } =
    value;
  if (
    !isFiniteNumber(pageCoverage) ||
    !isFiniteNumber(nativeBlockCoverage) ||
    !isFiniteNumber(placeholderRate) ||
    !isFiniteNumber(linkResolution) ||
    !isFiniteNumber(relationIntegrity)
  ) {
    return null;
  }
  return { pageCoverage, nativeBlockCoverage, placeholderRate, linkResolution, relationIntegrity };
}

function parseResponse(value: unknown): SyntheticImportResponse | null {
  if (!isRecord(value)) return null;
  const { pageIds, report, metrics, unmigratable } = value;
  if (!isStringArray(pageIds) || !isStringArray(unmigratable)) return null;
  const parsedReport = parseReport(report);
  const parsedMetrics = parseMetrics(metrics);
  if (parsedReport === null || parsedMetrics === null) return null;
  return {
    pageIds: [...pageIds],
    report: parsedReport,
    metrics: parsedMetrics,
    unmigratable: [...unmigratable],
  };
}

async function parseErrorMessage(res: Response): Promise<{ message: string; code: string | null }> {
  const text = await res.text().catch(() => '');
  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch {
    parsed = undefined;
  }
  if (isRecord(parsed) && isRecord(parsed['error'])) {
    const errorBody = parsed['error'];
    const message = errorBody['message'];
    const code = errorBody['code'];
    return {
      message:
        typeof message === 'string' && message.length > 0
          ? message
          : `Request failed with status ${res.status}`,
      code: typeof code === 'string' ? code : null,
    };
  }
  return { message: `Request failed with status ${res.status}`, code: null };
}

export function createHttpImportClient(options: HttpImportClientOptions): {
  importSample(workspaceId: string): Promise<SyntheticImportResponse>;
} {
  const subject = options.subject;
  if (!isValidStubSubject(subject)) {
    throw new Error('Invalid stub subject');
  }
  const rawBase = options.baseUrl ?? '';
  let baseEnd = rawBase.length;
  while (baseEnd > 0 && rawBase.charCodeAt(baseEnd - 1) === 47) {
    baseEnd -= 1;
  }
  const base = rawBase.slice(0, baseEnd);
  const fetchImpl: typeof fetch =
    options.fetchImpl ?? ((input, init) => globalThis.fetch(input, init));

  return {
    async importSample(workspaceId: string): Promise<SyntheticImportResponse> {
      let res: Response;
      try {
        res = await fetchImpl(
          `${base}/v1/workspaces/${encodeURIComponent(workspaceId)}/imports/synthetic`,
          {
            method: 'POST',
            headers: {
              accept: 'application/json',
              'content-type': 'application/json',
              authorization: `Bearer stub:${subject}`,
            },
            body: JSON.stringify({ fixtureId: 'phase1-sample' }),
          },
        );
      } catch (error) {
        const networkError = new ApiClientError('Could not reach the API', 0, 'network_error');
        networkError.cause = error;
        throw networkError;
      }
      if (res.status !== 201) {
        const failure = await parseErrorMessage(res);
        throw new ApiClientError(failure.message, res.status, failure.code);
      }
      const data: unknown = await res.json();
      const parsed = parseResponse(data);
      if (parsed === null) {
        throw new Error('Invalid synthetic import response');
      }
      return parsed;
    },
  };
}
