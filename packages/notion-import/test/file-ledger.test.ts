import { NotNoteError } from '@notnote/shared';
import { describe, expect, it } from 'vitest';
import { buildFileLedger, checksumFile } from '../src/index.js';
import type { ExpectedFile, RetrievedFile } from '../src/index.js';

const ABC_SHA256 = 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad';
const EMPTY_SHA256 = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';
const SECRET_TEXT = 'private-file-content';

function bytes(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

function expectedFiles(...keys: string[]): ExpectedFile[] {
  return keys.map((key) => ({ key }));
}

function retrievedFile(
  key: string,
  text = `content of ${key}`,
  overrides: Partial<RetrievedFile> = {},
): RetrievedFile {
  const data = bytes(text);
  return { key, data, ...checksumFile(data), ...overrides };
}

function captureError(run: () => unknown): NotNoteError {
  try {
    run();
  } catch (error) {
    if (error instanceof NotNoteError) {
      return error;
    }
    throw error;
  }
  throw new Error('Expected the call to throw');
}

describe('checksumFile', () => {
  it('returns the known SHA-256 vector for abc in lowercase hex', () => {
    expect(checksumFile(bytes('abc'))).toEqual({ sha256: ABC_SHA256, byteLength: 3 });
  });

  it('hashes empty data', () => {
    expect(checksumFile(new Uint8Array())).toEqual({ sha256: EMPTY_SHA256, byteLength: 0 });
  });

  it('hashes only the visible range of a subarray', () => {
    expect(checksumFile(bytes('xxabcxx').subarray(2, 5))).toEqual({
      sha256: ABC_SHA256,
      byteLength: 3,
    });
  });
});

describe('buildFileLedger', () => {
  it('verifies every file whose bytes match the record', () => {
    expect(
      buildFileLedger(expectedFiles('a', 'b'), [retrievedFile('b'), retrievedFile('a')]),
    ).toEqual({
      total: 2,
      verified: 2,
      missing: [],
      corrupted: [],
      unexpected: [],
      fileRetrieval: 1,
    });
  });

  it('separates a missing file, a wrong checksum and a wrong length', () => {
    const ledger = buildFileLedger(expectedFiles('good', 'gone', 'bad-hash', 'bad-length'), [
      retrievedFile('good'),
      retrievedFile('bad-hash', 'abc', { sha256: EMPTY_SHA256 }),
      retrievedFile('bad-length', 'abc', { byteLength: 4 }),
    ]);

    expect(ledger).toEqual({
      total: 4,
      verified: 1,
      missing: ['gone'],
      corrupted: ['bad-hash', 'bad-length'],
      unexpected: [],
      fileRetrieval: 0.25,
    });
    expect(ledger.verified + ledger.missing.length + ledger.corrupted.length).toBe(ledger.total);
  });

  it('lists unexpected files without changing the total or the metric', () => {
    const ledger = buildFileLedger(expectedFiles('a', 'b'), [
      retrievedFile('a'),
      retrievedFile('extra'),
      retrievedFile('extra-bad', 'abc', { sha256: EMPTY_SHA256 }),
    ]);

    expect(ledger).toEqual({
      total: 2,
      verified: 1,
      missing: ['b'],
      corrupted: [],
      unexpected: ['extra', 'extra-bad'],
      fileRetrieval: 0.5,
    });
  });

  it('reports a retrieval of 1 when no files are expected', () => {
    const empty = {
      total: 0,
      verified: 0,
      missing: [],
      corrupted: [],
      unexpected: [],
      fileRetrieval: 1,
    };

    expect(buildFileLedger([], [])).toEqual(empty);
    expect(buildFileLedger([], [retrievedFile('extra')])).toEqual({
      ...empty,
      unexpected: ['extra'],
    });
  });

  it('verifies an empty file', () => {
    const ledger = buildFileLedger(expectedFiles('empty'), [
      { key: 'empty', data: new Uint8Array(), sha256: EMPTY_SHA256, byteLength: 0 },
    ]);

    expect(ledger.verified).toBe(1);
    expect(ledger.fileRetrieval).toBe(1);
  });

  it('compares checksums case-insensitively', () => {
    const ledger = buildFileLedger(expectedFiles('a'), [
      retrievedFile('a', 'abc', { sha256: ABC_SHA256.toUpperCase() }),
    ]);

    expect(ledger.verified).toBe(1);
    expect(ledger.corrupted).toEqual([]);
  });

  it('sorts keys by code unit order for shuffled input', () => {
    const wrong = { sha256: EMPTY_SHA256 };
    const ledger = buildFileLedger(
      expectedFiles('m-b', 'c-\u00e9', 'm-a', 'c-z', 'm-B', 'c-10', 'm-\u00e9', 'c-2'),
      [
        retrievedFile('u-b'),
        retrievedFile('c-2', 'abc', wrong),
        retrievedFile('u-\u00e9'),
        retrievedFile('c-\u00e9', 'abc', wrong),
        retrievedFile('u-B'),
        retrievedFile('c-10', 'abc', wrong),
        retrievedFile('c-z', 'abc', wrong),
      ],
    );

    expect(ledger.missing).toEqual(['m-B', 'm-a', 'm-b', 'm-\u00e9']);
    expect(ledger.corrupted).toEqual(['c-10', 'c-2', 'c-z', 'c-\u00e9']);
    expect(ledger.unexpected).toEqual(['u-B', 'u-b', 'u-\u00e9']);
  });

  it('does not mutate its inputs', () => {
    const expected = expectedFiles('b', 'a');
    const retrieved = [
      retrievedFile('z'),
      retrievedFile('b', 'abc', { sha256: ABC_SHA256.toUpperCase() }),
    ];
    const expectedBefore = structuredClone(expected);
    const retrievedBefore = structuredClone(retrieved);
    for (const file of [...expected, ...retrieved]) {
      Object.freeze(file);
    }
    Object.freeze(expected);
    Object.freeze(retrieved);

    buildFileLedger(expected, retrieved);

    expect(expected).toEqual(expectedBefore);
    expect(retrieved).toEqual(retrievedBefore);
  });

  it.each(['', '   ', '\t\n'])('rejects the blank key %j in either input', (key) => {
    const fromExpected = captureError(() => buildFileLedger(expectedFiles('a', key), []));
    const fromRetrieved = captureError(() =>
      buildFileLedger([], [retrievedFile(key, SECRET_TEXT)]),
    );

    expect(fromExpected.code).toBe('invalid_file_key');
    expect(fromExpected.message).toBe('expected[1].key must not be blank');
    expect(fromRetrieved.code).toBe('invalid_file_key');
    expect(fromRetrieved.message).toBe('retrieved[0].key must not be blank');
  });

  it('rejects duplicate keys within either input', () => {
    const fromExpected = captureError(() => buildFileLedger(expectedFiles('a', 'b', 'a'), []));
    const fromRetrieved = captureError(() =>
      buildFileLedger(expectedFiles('a'), [
        retrievedFile('a', SECRET_TEXT),
        retrievedFile('a', SECRET_TEXT),
      ]),
    );

    expect(fromExpected.code).toBe('duplicate_file_key');
    expect(fromExpected.message).toBe('expected[2].key duplicates an earlier key');
    expect(fromRetrieved.code).toBe('duplicate_file_key');
    expect(fromRetrieved.message).toBe('retrieved[1].key duplicates an earlier key');
  });

  it.each([
    ['empty', ''],
    ['too short', ABC_SHA256.slice(1)],
    ['too long', `${ABC_SHA256}0`],
    ['not hex', `g${ABC_SHA256.slice(1)}`],
    ['followed by a newline', `${ABC_SHA256}\n`],
  ])('rejects a recorded checksum that is %s', (_name, sha256) => {
    const error = captureError(() =>
      buildFileLedger(expectedFiles('a'), [retrievedFile('a', SECRET_TEXT, { sha256 })]),
    );

    expect(error.code).toBe('invalid_file_checksum');
    expect(error.message).toBe('retrieved[0].sha256 must be 64 hex characters');
  });

  it.each([-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY])(
    'rejects the recorded length %d',
    (byteLength) => {
      const error = captureError(() =>
        buildFileLedger(expectedFiles('a'), [retrievedFile('a', SECRET_TEXT, { byteLength })]),
      );

      expect(error.code).toBe('invalid_file_length');
      expect(error.message).toBe('retrieved[0].byteLength must be a non-negative integer');
    },
  );

  it('validates unexpected files too', () => {
    expect(() => buildFileLedger([], [retrievedFile('extra', 'abc', { sha256: 'nope' })])).toThrow(
      'retrieved[0].sha256 must be 64 hex characters',
    );
  });
});
