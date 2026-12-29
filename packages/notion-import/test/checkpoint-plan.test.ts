import { describe, expect, it } from 'vitest';
import { planImportResume } from '../src/index.js';
import type { ImportCheckpoint, ImportPass, ImportStep } from '../src/index.js';

function entry(objectKey: string, pass: ImportPass, contentHash = 'h1'): ImportStep {
  return { objectKey, pass, contentHash };
}

function allPasses(objectKey: string): ImportStep[] {
  return [entry(objectKey, 1), entry(objectKey, 2), entry(objectKey, 3)];
}

function withField(field: keyof ImportStep, value: unknown): ImportStep {
  const invalid = entry('page-a', 1);
  Reflect.set(invalid, field, value);
  return invalid;
}

describe('planImportResume', () => {
  it('returns an empty plan for empty inputs', () => {
    expect(planImportResume([], [])).toEqual({ pending: [], completed: [], stale: [] });
  });

  it('marks every step as new on the first run', () => {
    const plan = planImportResume([...allPasses('page-a'), ...allPasses('page-b')], []);

    expect(plan.pending).toEqual([
      { step: entry('page-a', 1), reason: 'new' },
      { step: entry('page-b', 1), reason: 'new' },
      { step: entry('page-a', 2), reason: 'new' },
      { step: entry('page-b', 2), reason: 'new' },
      { step: entry('page-a', 3), reason: 'new' },
      { step: entry('page-b', 3), reason: 'new' },
    ]);
    expect(plan.completed).toEqual([]);
    expect(plan.stale).toEqual([]);
  });

  it('has nothing pending after a fully completed run', () => {
    const steps = allPasses('page-a');

    expect(planImportResume(steps, [...steps].reverse())).toEqual({
      pending: [],
      completed: steps,
      stale: [],
    });
  });

  it('resumes after an interruption in the middle of pass 2', () => {
    const steps = [...allPasses('page-a'), ...allPasses('page-b')];
    const checkpoints = [entry('page-a', 1), entry('page-b', 1), entry('page-a', 2)];

    expect(planImportResume(steps, checkpoints)).toEqual({
      pending: [
        { step: entry('page-b', 2), reason: 'new' },
        { step: entry('page-a', 3), reason: 'new' },
        { step: entry('page-b', 3), reason: 'new' },
      ],
      completed: checkpoints,
      stale: [],
    });
  });

  it('reruns later passes of only the object whose pass 1 hash changed', () => {
    const steps = [
      entry('page-a', 1, 'h2'),
      entry('page-a', 2),
      entry('page-a', 3),
      ...allPasses('page-b'),
    ];
    const checkpoints = [...allPasses('page-a'), ...allPasses('page-b')];

    expect(planImportResume(steps, checkpoints)).toEqual({
      pending: [
        { step: entry('page-a', 1, 'h2'), reason: 'changed' },
        { step: entry('page-a', 2), reason: 'earlier-pass' },
        { step: entry('page-a', 3), reason: 'earlier-pass' },
      ],
      completed: allPasses('page-b'),
      stale: [],
    });
  });

  it('keeps pass 1 completed when the pass 2 hash changed', () => {
    const steps = [entry('page-a', 1), entry('page-a', 2, 'h2'), entry('page-a', 3)];

    expect(planImportResume(steps, allPasses('page-a'))).toEqual({
      pending: [
        { step: entry('page-a', 2, 'h2'), reason: 'changed' },
        { step: entry('page-a', 3), reason: 'earlier-pass' },
      ],
      completed: [entry('page-a', 1)],
      stale: [],
    });
  });

  it('prefers new and changed over earlier-pass', () => {
    const steps = [entry('page-a', 1), entry('page-a', 2, 'h2'), entry('page-a', 3)];

    expect(planImportResume(steps, [entry('page-a', 2)]).pending).toEqual([
      { step: entry('page-a', 1), reason: 'new' },
      { step: entry('page-a', 2, 'h2'), reason: 'changed' },
      { step: entry('page-a', 3), reason: 'new' },
    ]);
  });

  it('reruns a completed later pass when its pass 1 checkpoint is missing', () => {
    const plan = planImportResume(allPasses('page-a'), [entry('page-a', 3), entry('page-a', 2)]);

    expect(plan.pending.map(({ reason }) => reason)).toEqual([
      'new',
      'earlier-pass',
      'earlier-pass',
    ]);
    expect(plan.completed).toEqual([]);
  });

  it('completes a later pass when the object has no earlier step', () => {
    const steps = [entry('page-a', 3)];

    expect(planImportResume(steps, steps).completed).toEqual(steps);
  });

  it('reports stale checkpoints in input order without planning them', () => {
    const checkpoints = [
      entry('removed', 2, 'old'),
      entry('page-a', 1),
      entry('page-a', 3),
      entry('removed', 1),
    ];

    expect(planImportResume([entry('page-a', 1)], checkpoints)).toEqual({
      pending: [],
      completed: [entry('page-a', 1)],
      stale: [entry('removed', 2, 'old'), entry('page-a', 3), entry('removed', 1)],
    });
  });

  it('orders shuffled steps by pass, then by input order', () => {
    const steps = [
      entry('z', 3),
      entry('done-z', 2),
      entry('a', 2),
      entry('z', 1),
      entry('done-a', 2),
      entry('done-z', 1),
      entry('z', 2),
      entry('a', 1),
      entry('done-a', 1),
    ];
    const checkpoints = [
      entry('done-a', 1),
      entry('done-a', 2),
      entry('done-z', 1),
      entry('done-z', 2),
    ];
    const plan = planImportResume(steps, checkpoints);

    expect(plan.pending.map(({ step }) => step)).toEqual([
      entry('z', 1),
      entry('a', 1),
      entry('a', 2),
      entry('z', 2),
      entry('z', 3),
    ]);
    expect(plan.completed).toEqual([
      entry('done-z', 1),
      entry('done-a', 1),
      entry('done-z', 2),
      entry('done-a', 2),
    ]);
  });

  it('keeps keys with separators and surrounding spaces distinct', () => {
    const keys = ['a', 'a:1', 'a|1', '1:a', '1|a', 'a\u001f1', 'a\u00001', ' a', '["a",1]'];
    const steps = keys.flatMap(allPasses);

    for (const key of keys) {
      const plan = planImportResume(steps, allPasses(key));
      expect(plan.completed).toEqual(allPasses(key));
      expect(plan.pending).toHaveLength(steps.length - 3);
      expect(plan.stale).toEqual([]);
    }
  });

  it.each([
    ['empty object key', withField('objectKey', ''), 'invalid_import_object_key'],
    ['blank object key', withField('objectKey', ' \t'), 'invalid_import_object_key'],
    ['non-string object key', withField('objectKey', 7), 'invalid_import_object_key'],
    ['empty hash', withField('contentHash', ''), 'invalid_import_content_hash'],
    ['blank hash', withField('contentHash', ' \n'), 'invalid_import_content_hash'],
    ['missing hash', withField('contentHash', undefined), 'invalid_import_content_hash'],
    ['pass 0', withField('pass', 0), 'invalid_import_pass'],
    ['pass 4', withField('pass', 4), 'invalid_import_pass'],
    ['fractional pass', withField('pass', 1.5), 'invalid_import_pass'],
    ['NaN pass', withField('pass', Number.NaN), 'invalid_import_pass'],
    ['string pass', withField('pass', '1'), 'invalid_import_pass'],
  ])('rejects %s in either input', (_name, invalid, code) => {
    expect(() => planImportResume([invalid], [])).toThrow(Error);
    expect(() => planImportResume([invalid], [])).toThrow(expect.objectContaining({ code }));
    expect(() => planImportResume([], [invalid])).toThrow(expect.objectContaining({ code }));
  });

  it('rejects duplicate object key and pass pairs within either input', () => {
    const duplicates = [entry('page-a', 1), entry('page-b', 1), entry('page-a', 1, 'h2')];
    const error = expect.objectContaining({ code: 'duplicate_import_step' });

    expect(() => planImportResume(duplicates, [])).toThrow(error);
    expect(() => planImportResume([], duplicates)).toThrow(error);
  });

  it('does not mutate inputs or share entries with them', () => {
    const steps = [entry('page-a', 2), entry('page-a', 1), entry('page-b', 1)];
    const checkpoints = [entry('removed', 1), entry('page-b', 1)];
    const stepsBefore = structuredClone(steps);
    const checkpointsBefore = structuredClone(checkpoints);
    for (const item of [...steps, ...checkpoints]) {
      Object.freeze(item);
    }

    const plan = planImportResume(Object.freeze(steps), Object.freeze(checkpoints));
    const outputs = [...plan.pending.map(({ step }) => step), ...plan.completed, ...plan.stale];
    for (const output of outputs) {
      Object.assign(output, { contentHash: 'edited' });
    }

    expect(outputs).toHaveLength(4);
    expect(steps).toEqual(stepsBefore);
    expect(checkpoints).toEqual(checkpointsBefore);
  });

  it('executes every step exactly once when a run stops after any step and resumes', () => {
    const steps = [
      ...allPasses('page-a').reverse(),
      entry('page:b', 2),
      entry('page:b', 1),
      ...allPasses('page|c'),
    ];
    const expected = planImportResume(steps, []).pending.map(({ step }) => step);
    expect(expected).toHaveLength(steps.length);

    for (let stopAfter = 0; stopAfter <= steps.length; stopAfter += 1) {
      const executed: ImportStep[] = [];
      const checkpoints: ImportCheckpoint[] = [];
      const run = (limit: number): void => {
        for (const { step } of planImportResume(steps, checkpoints).pending.slice(0, limit)) {
          executed.push(step);
          checkpoints.push({ ...step });
        }
      };

      run(stopAfter);
      expect(executed).toHaveLength(stopAfter);
      run(steps.length);

      expect(executed).toEqual(expected);
      expect(planImportResume(steps, checkpoints)).toEqual({
        pending: [],
        completed: expected,
        stale: [],
      });
    }
  });
});
