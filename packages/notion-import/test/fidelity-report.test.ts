import { describe, expect, it } from 'vitest';
import type { ImportFidelityReport } from '@notnote/shared';
import {
  DEFAULT_FIDELITY_TARGETS,
  NOTION_BLOCK_MAP,
  buildFidelityReport,
  evaluateFidelityTargets,
  isNativeMapping,
  placeholderRate,
} from '../src/index';
import type { FidelityEvaluation, FidelityReportInput, FidelityTargets } from '../src/index';

const TARGETS: FidelityTargets = {
  pageCoverage: 1,
  nativeBlockCoverage: 0.95,
  placeholderRate: 0.05,
  linkResolution: 0.98,
  relationIntegrity: 0.98,
  fileRetrieval: 0.995,
};

const EXPECTED_REPORT_KEYS = [
  'blocksNative',
  'blocksPlaceholder',
  'blocksTotal',
  'generatedAt',
  'linksResolved',
  'linksTotal',
  'pagesImported',
  'pagesTotal',
  'relationsTotal',
  'relationsValid',
  'unsupported',
];

type NumericReportField =
  | 'pagesTotal'
  | 'pagesImported'
  | 'blocksTotal'
  | 'blocksNative'
  | 'linksTotal'
  | 'linksResolved'
  | 'relationsTotal'
  | 'relationsValid';

const NUMERIC_FIELDS: readonly NumericReportField[] = [
  'pagesTotal',
  'pagesImported',
  'blocksTotal',
  'blocksNative',
  'linksTotal',
  'linksResolved',
  'relationsTotal',
  'relationsValid',
];

function makeInput(overrides: Partial<FidelityReportInput> = {}): FidelityReportInput {
  return {
    pagesTotal: 10,
    pagesImported: 10,
    blocksTotal: 100,
    blocksNative: 96,
    linksTotal: 50,
    linksResolved: 49,
    relationsTotal: 20,
    relationsValid: 20,
    unsupported: [],
    generatedAt: '2026-12-28T10:00:00.000Z',
    ...overrides,
  };
}

function makeReport(overrides: Partial<FidelityReportInput> = {}): ImportFidelityReport {
  return buildFidelityReport(makeInput(overrides));
}

describe('buildFidelityReport', () => {
  it('returns exactly the ImportFidelityReport keys with computed placeholder count', () => {
    const report = buildFidelityReport(
      makeInput({ blocksTotal: 20, blocksNative: 19, unsupported: ['embed'] }),
    );

    expect(Object.keys(report).sort()).toEqual(EXPECTED_REPORT_KEYS);
    expect(report).toEqual({
      pagesTotal: 10,
      pagesImported: 10,
      blocksTotal: 20,
      blocksNative: 19,
      blocksPlaceholder: 1,
      linksTotal: 50,
      linksResolved: 49,
      relationsTotal: 20,
      relationsValid: 20,
      unsupported: ['embed'],
      generatedAt: '2026-12-28T10:00:00.000Z',
    });
    expect(report.blocksNative + report.blocksPlaceholder).toBe(report.blocksTotal);
  });

  it('copies unsupported so caller array mutation cannot mutate the report', () => {
    const unsupported = ['meeting_notes'];
    const report = buildFidelityReport(makeInput({ unsupported }));

    expect(report.unsupported).not.toBe(unsupported);
    unsupported.push('transcription');
    unsupported[0] = 'changed';
    expect(report.unsupported).toEqual(['meeting_notes']);
  });

  it('rejects negative, fractional, NaN, and unsafe-integer counts for every numeric field', () => {
    const badValues = [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 53];
    for (const field of NUMERIC_FIELDS) {
      for (const value of badValues) {
        expect(() => buildFidelityReport({ ...makeInput(), [field]: value })).toThrow(Error);
      }
    }
  });

  it('rejects inconsistent totals instead of computing negative or out-of-range ratios', () => {
    expect(() => buildFidelityReport(makeInput({ blocksTotal: 10, blocksNative: 11 }))).toThrow(
      /blocksNative/,
    );
    expect(() => buildFidelityReport(makeInput({ pagesTotal: 5, pagesImported: 6 }))).toThrow(
      /pagesImported/,
    );
    expect(() => buildFidelityReport(makeInput({ linksTotal: 3, linksResolved: 4 }))).toThrow(
      /linksResolved/,
    );
    expect(() => buildFidelityReport(makeInput({ relationsTotal: 1, relationsValid: 2 }))).toThrow(
      /relationsValid/,
    );
  });

  it('rejects non-ISO-like or unparseable generatedAt strings', () => {
    for (const generatedAt of [
      '',
      'not-a-date',
      '2026-12-28',
      '2026-12-28 10:00:00.000Z',
      '2026-99-99T99:99:99Z',
    ]) {
      expect(() => buildFidelityReport(makeInput({ generatedAt }))).toThrow(Error);
    }
  });
});

describe('evaluateFidelityTargets', () => {
  it('fails native block coverage and allPassed on an empty zero-block report', () => {
    const report = makeReport({
      pagesTotal: 0,
      pagesImported: 0,
      blocksTotal: 0,
      blocksNative: 0,
      linksTotal: 0,
      linksResolved: 0,
      relationsTotal: 0,
      relationsValid: 0,
    });
    const evaluation: FidelityEvaluation = evaluateFidelityTargets(
      report,
      { expected: 0, retrieved: 0 },
      TARGETS,
    );

    expect(evaluation.metrics).toEqual({
      pageCoverage: 1,
      nativeBlockCoverage: 0,
      placeholderRate: 0,
      linkResolution: 1,
      relationIntegrity: 1,
      fileRetrieval: 1,
    });
    expect(evaluation.passes).toEqual({
      pageCoverage: true,
      nativeBlockCoverage: false,
      placeholderRate: true,
      linkResolution: true,
      relationIntegrity: true,
      fileRetrieval: true,
    });
    expect(evaluation.passes.nativeBlockCoverage).toBe(false);
    expect(evaluation.allPassed).toBe(false);
  });

  it('uses inclusive placeholderRate boundary (lower is better)', () => {
    const atBoundary = evaluateFidelityTargets(
      makeReport({ blocksTotal: 20, blocksNative: 19 }),
      { expected: 100, retrieved: 100 },
      TARGETS,
    );
    expect(atBoundary.metrics.placeholderRate).toBe(0.05);
    expect(atBoundary.metrics.nativeBlockCoverage).toBe(0.95);
    expect(atBoundary.passes.placeholderRate).toBe(true);
    expect(atBoundary.passes.nativeBlockCoverage).toBe(true);
    expect(atBoundary.allPassed).toBe(true);

    const aboveBoundary = evaluateFidelityTargets(
      makeReport({ blocksTotal: 20, blocksNative: 18 }),
      { expected: 100, retrieved: 100 },
      TARGETS,
    );
    expect(aboveBoundary.metrics.placeholderRate).toBe(0.1);
    expect(aboveBoundary.passes.placeholderRate).toBe(false);
    expect(aboveBoundary.allPassed).toBe(false);
  });

  it('uses zero-denominator conventions 1 except nativeBlockCoverage 0', () => {
    const report = makeReport({
      pagesTotal: 0,
      pagesImported: 0,
      linksTotal: 0,
      linksResolved: 0,
      relationsTotal: 0,
      relationsValid: 0,
    });
    const evaluation = evaluateFidelityTargets(report, { expected: 0, retrieved: 0 }, TARGETS);

    expect(evaluation.metrics.pageCoverage).toBe(1);
    expect(evaluation.metrics.linkResolution).toBe(1);
    expect(evaluation.metrics.relationIntegrity).toBe(1);
    expect(evaluation.metrics.fileRetrieval).toBe(1);
    expect(evaluation.allPassed).toBe(true);
  });

  it('evaluates fileRetrieval against target 0.995 inclusively', () => {
    const report = makeReport();
    const exactBoundary = evaluateFidelityTargets(
      report,
      { expected: 200, retrieved: 199 },
      TARGETS,
    );
    expect(exactBoundary.metrics.fileRetrieval).toBe(0.995);
    expect(exactBoundary.passes.fileRetrieval).toBe(true);
    expect(exactBoundary.allPassed).toBe(true);

    const belowBoundary = evaluateFidelityTargets(
      report,
      { expected: 200, retrieved: 198 },
      TARGETS,
    );
    expect(belowBoundary.metrics.fileRetrieval).toBe(0.99);
    expect(belowBoundary.passes.fileRetrieval).toBe(false);
    expect(belowBoundary.allPassed).toBe(false);

    const stricterTargets: FidelityTargets = { ...TARGETS, fileRetrieval: 0.999 };
    expect(
      evaluateFidelityTargets(report, { expected: 200, retrieved: 199 }, stricterTargets).passes
        .fileRetrieval,
    ).toBe(false);
  });

  it('treats exact target equality as passing for every metric and computes allPassed as AND', () => {
    const report = makeReport({
      pagesTotal: 2,
      pagesImported: 1,
      blocksTotal: 2,
      blocksNative: 1,
      linksTotal: 2,
      linksResolved: 1,
      relationsTotal: 2,
      relationsValid: 1,
    });
    const exactTargets: FidelityTargets = {
      pageCoverage: 0.5,
      nativeBlockCoverage: 0.5,
      placeholderRate: 0.5,
      linkResolution: 0.5,
      relationIntegrity: 0.5,
      fileRetrieval: 0.5,
    };
    const files = { expected: 2, retrieved: 1 };
    expect(evaluateFidelityTargets(report, files, exactTargets).allPassed).toBe(true);

    const stricter: readonly FidelityTargets[] = [
      { ...exactTargets, pageCoverage: 0.51 },
      { ...exactTargets, nativeBlockCoverage: 0.51 },
      { ...exactTargets, placeholderRate: 0.49 },
      { ...exactTargets, linkResolution: 0.51 },
      { ...exactTargets, relationIntegrity: 0.51 },
      { ...exactTargets, fileRetrieval: 0.51 },
    ];
    for (const targets of stricter) {
      const evaluation = evaluateFidelityTargets(report, files, targets);
      const passValues = [
        evaluation.passes.pageCoverage,
        evaluation.passes.nativeBlockCoverage,
        evaluation.passes.placeholderRate,
        evaluation.passes.linkResolution,
        evaluation.passes.relationIntegrity,
        evaluation.passes.fileRetrieval,
      ];
      expect(passValues.filter((value) => !value)).toHaveLength(1);
      expect(evaluation.allPassed).toBe(false);
    }
  });

  it('rejects invalid file counts including retrieved greater than expected', () => {
    const report = makeReport();
    const badFiles = [
      { expected: 200, retrieved: 201 },
      { expected: -1, retrieved: 0 },
      { expected: 10, retrieved: -1 },
      { expected: 10, retrieved: 1.5 },
      { expected: 1.5, retrieved: 1 },
      { expected: Number.NaN, retrieved: 0 },
    ];
    for (const files of badFiles) {
      expect(() => evaluateFidelityTargets(report, files, TARGETS)).toThrow(Error);
    }
  });

  it('accepts DEFAULT_FIDELITY_TARGETS from package root', () => {
    const report = makeReport({
      pagesTotal: 100,
      pagesImported: 100,
      blocksTotal: 100,
      blocksNative: 95,
      linksTotal: 100,
      linksResolved: 98,
      relationsTotal: 100,
      relationsValid: 98,
    });
    const evaluation = evaluateFidelityTargets(
      report,
      { expected: 200, retrieved: 199 },
      DEFAULT_FIDELITY_TARGETS,
    );
    expect(evaluation.allPassed).toBe(true);
  });
});

describe('fidelity report public re-exports', () => {
  it('exposes new helpers alongside unchanged existing exports', () => {
    expect(typeof buildFidelityReport).toBe('function');
    expect(typeof evaluateFidelityTargets).toBe('function');
    expect(NOTION_BLOCK_MAP.paragraph).toBe('paragraph');
    expect(isNativeMapping('paragraph')).toBe(true);
    expect(placeholderRate(0, 0)).toBe(0);
    expect(placeholderRate(100, 5)).toBe(0.05);
    expect(DEFAULT_FIDELITY_TARGETS.fileRetrieval).toBe(0.995);
  });
});
