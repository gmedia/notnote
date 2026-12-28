import { NotNoteError } from '@notnote/shared';
import type { ImportFidelityReport } from '@notnote/shared';
import type { FidelityTargets } from './index.js';

const ISO_LIKE_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T/;

export interface FidelityReportInput {
  readonly pagesTotal: number;
  readonly pagesImported: number;
  readonly blocksTotal: number;
  readonly blocksNative: number;
  readonly linksTotal: number;
  readonly linksResolved: number;
  readonly relationsTotal: number;
  readonly relationsValid: number;
  readonly unsupported: readonly string[];
  readonly generatedAt: string;
}

export interface FidelityEvaluation {
  readonly metrics: {
    readonly pageCoverage: number;
    readonly nativeBlockCoverage: number;
    readonly placeholderRate: number;
    readonly linkResolution: number;
    readonly relationIntegrity: number;
    readonly fileRetrieval: number;
  };
  readonly passes: {
    readonly pageCoverage: boolean;
    readonly nativeBlockCoverage: boolean;
    readonly placeholderRate: boolean;
    readonly linkResolution: boolean;
    readonly relationIntegrity: boolean;
    readonly fileRetrieval: boolean;
  };
  readonly allPassed: boolean;
}

function assertCount(value: number, field: string, code: string): void {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new NotNoteError(code, `${field} must be a non-negative safe integer`);
  }
}

export function buildFidelityReport(input: FidelityReportInput): ImportFidelityReport {
  const code = 'invalid_fidelity_report_input';
  assertCount(input.pagesTotal, 'pagesTotal', code);
  assertCount(input.pagesImported, 'pagesImported', code);
  assertCount(input.blocksTotal, 'blocksTotal', code);
  assertCount(input.blocksNative, 'blocksNative', code);
  assertCount(input.linksTotal, 'linksTotal', code);
  assertCount(input.linksResolved, 'linksResolved', code);
  assertCount(input.relationsTotal, 'relationsTotal', code);
  assertCount(input.relationsValid, 'relationsValid', code);

  if (input.blocksNative > input.blocksTotal) {
    throw new NotNoteError(code, 'blocksNative must be <= blocksTotal');
  }
  if (input.pagesImported > input.pagesTotal) {
    throw new NotNoteError(code, 'pagesImported must be <= pagesTotal');
  }
  if (input.linksResolved > input.linksTotal) {
    throw new NotNoteError(code, 'linksResolved must be <= linksTotal');
  }
  if (input.relationsValid > input.relationsTotal) {
    throw new NotNoteError(code, 'relationsValid must be <= relationsTotal');
  }
  if (
    typeof input.generatedAt !== 'string' ||
    !ISO_LIKE_TIMESTAMP.test(input.generatedAt) ||
    !Number.isFinite(Date.parse(input.generatedAt))
  ) {
    throw new NotNoteError(code, 'generatedAt must be an ISO-like timestamp string');
  }
  for (const entry of input.unsupported) {
    if (typeof entry !== 'string') {
      throw new NotNoteError(code, 'unsupported entries must be strings');
    }
  }

  return {
    pagesTotal: input.pagesTotal,
    pagesImported: input.pagesImported,
    blocksTotal: input.blocksTotal,
    blocksNative: input.blocksNative,
    blocksPlaceholder: input.blocksTotal - input.blocksNative,
    linksTotal: input.linksTotal,
    linksResolved: input.linksResolved,
    relationsTotal: input.relationsTotal,
    relationsValid: input.relationsValid,
    unsupported: [...input.unsupported],
    generatedAt: input.generatedAt,
  };
}

/**
 * Computes product-spec §4.6 fidelity metrics and compares each against `targets`:
 * - `pageCoverage` = `pagesTotal === 0 ? 1 : pagesImported / pagesTotal`, passes iff `>= targets.pageCoverage`.
 * - `nativeBlockCoverage` = `blocksTotal === 0 ? 0 : blocksNative / blocksTotal`, passes iff `>= targets.nativeBlockCoverage`
 *   (zero blocks yields `0` so an empty import never passes vacuously).
 * - `placeholderRate` = `blocksTotal === 0 ? 0 : blocksPlaceholder / blocksTotal`, passes iff `<= targets.placeholderRate`
 *   (lower is better).
 * - `linkResolution` = `linksTotal === 0 ? 1 : linksResolved / linksTotal`, passes iff `>= targets.linkResolution`.
 * - `relationIntegrity` = `relationsTotal === 0 ? 1 : relationsValid / relationsTotal`, passes iff `>= targets.relationIntegrity`.
 * - `fileRetrieval` = `files.expected === 0 ? 1 : files.retrieved / files.expected`, passes iff `>= targets.fileRetrieval`
 *   (normative default `0.995` in `DEFAULT_FIDELITY_TARGETS`).
 * `allPassed` is the boolean AND of all six `passes` flags.
 */
export function evaluateFidelityTargets(
  report: ImportFidelityReport,
  files: { readonly expected: number; readonly retrieved: number },
  targets: FidelityTargets,
): FidelityEvaluation {
  const code = 'invalid_fidelity_files_input';
  assertCount(files.expected, 'files.expected', code);
  assertCount(files.retrieved, 'files.retrieved', code);
  if (files.retrieved > files.expected) {
    throw new NotNoteError(code, 'files.retrieved must be <= files.expected');
  }

  const pageCoverage = report.pagesTotal === 0 ? 1 : report.pagesImported / report.pagesTotal;
  const nativeBlockCoverage =
    report.blocksTotal === 0 ? 0 : report.blocksNative / report.blocksTotal;
  const placeholderRateValue =
    report.blocksTotal === 0 ? 0 : report.blocksPlaceholder / report.blocksTotal;
  const linkResolution = report.linksTotal === 0 ? 1 : report.linksResolved / report.linksTotal;
  const relationIntegrity =
    report.relationsTotal === 0 ? 1 : report.relationsValid / report.relationsTotal;
  const fileRetrieval = files.expected === 0 ? 1 : files.retrieved / files.expected;

  const passes = {
    pageCoverage: pageCoverage >= targets.pageCoverage,
    nativeBlockCoverage: nativeBlockCoverage >= targets.nativeBlockCoverage,
    placeholderRate: placeholderRateValue <= targets.placeholderRate,
    linkResolution: linkResolution >= targets.linkResolution,
    relationIntegrity: relationIntegrity >= targets.relationIntegrity,
    fileRetrieval: fileRetrieval >= targets.fileRetrieval,
  };

  const allPassed =
    passes.pageCoverage &&
    passes.nativeBlockCoverage &&
    passes.placeholderRate &&
    passes.linkResolution &&
    passes.relationIntegrity &&
    passes.fileRetrieval;

  return {
    metrics: {
      pageCoverage,
      nativeBlockCoverage,
      placeholderRate: placeholderRateValue,
      linkResolution,
      relationIntegrity,
      fileRetrieval,
    },
    passes,
    allPassed,
  };
}
