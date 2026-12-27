import { describe, expect, it } from 'vitest';
import { NotNoteError } from '@notnote/shared';
import {
  ACL_DECISION_TTL_DEFAULT_MS,
  ACL_DECISION_TTL_MAX_MS,
  ACL_INVALIDATE_CHANNEL,
  ACL_LOAD_MAX_RETRIES,
  ACL_VERSION_HINT_TTL_DEFAULT_MS,
  ACL_VERSION_HINT_TTL_MAX_MS,
  createAclDecisionCache,
  createAclVersionHintCache,
  getCurrentAclDecisions,
  parseAclInvalidationMessage,
} from '../src/index';
import type {
  AclDecisionCache,
  AclDecisionEntry,
  AclDecisionKey,
  AclDecisionStore,
  AclGrantSnapshot,
  AclSubjectResource,
} from '../src/index';

interface FakeClock {
  readonly now: () => number;
  readonly advance: (ms: number) => void;
  readonly set: (ms: number) => void;
}

function makeClock(start = 0): FakeClock {
  let current = start;
  return {
    now: () => current,
    advance: (ms: number) => {
      current += ms;
    },
    set: (ms: number) => {
      current = ms;
    },
  };
}

async function expectNotNoteCode(promise: Promise<unknown>, code: string): Promise<NotNoteError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(NotNoteError);
    if (!(error instanceof NotNoteError)) {
      throw error;
    }
    expect(error.code).toBe(code);
    return error;
  }
  throw new NotNoteError('expected_rejection', 'Expected promise to reject with NotNoteError');
}

function expectSyncNotNoteCode(fn: () => unknown, code: string): void {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(NotNoteError);
    if (!(error instanceof NotNoteError)) {
      throw error;
    }
    expect(error.code).toBe(code);
    return;
  }
  throw new NotNoteError('expected_throw', 'Expected function to throw NotNoteError');
}

function makeKey(overrides?: Partial<AclDecisionKey>): AclDecisionKey {
  return {
    workspaceId: 'ws-1',
    aclVersion: 10,
    subjectId: 'user-1',
    resourceId: 'page-1',
    ...overrides,
  };
}

function makeSubject(overrides?: Partial<AclSubjectResource>): AclSubjectResource {
  return {
    workspaceId: 'ws-1',
    subjectId: 'user-1',
    resourceId: 'page-1',
    ...overrides,
  };
}

function makeStaticStore(version: number, snapshot: AclGrantSnapshot): AclDecisionStore {
  return {
    readWorkspaceAclVersion: () => version,
    readAclGrants: () => snapshot,
  };
}

describe('ACL decision cache constants and TTL rules', () => {
  it('exports exact channel, TTL bounds, and retry budget constants', () => {
    expect(ACL_INVALIDATE_CHANNEL).toBe('acl:invalidate');
    expect(ACL_DECISION_TTL_DEFAULT_MS).toBe(2_000);
    expect(ACL_DECISION_TTL_MAX_MS).toBe(3_000);
    expect(ACL_VERSION_HINT_TTL_DEFAULT_MS).toBe(1_000);
    expect(ACL_VERSION_HINT_TTL_MAX_MS).toBe(1_000);
    expect(ACL_LOAD_MAX_RETRIES).toBe(2);
  });

  it('stores and returns cached decisions only for the current aclVersion', () => {
    const clock = makeClock();
    const cache = createAclDecisionCache({ now: clock.now });
    expect(cache.set(makeKey({ aclVersion: 10 }), 'edit')).toBe(true);
    expect(cache.get(makeKey({ aclVersion: 10 }))).toBe('edit');
    expect(cache.get(makeKey({ aclVersion: 9 }))).toBeUndefined();
    expect(cache.get(makeKey({ aclVersion: 11 }))).toBeUndefined();
    expect(cache.knownAclVersion('ws-1')).toBe(10);
  });

  it('supports default performance clock version invalidation without timing assertions', () => {
    const cache = createAclDecisionCache();
    expect(cache.set(makeKey(), 'read')).toBe(true);
    expect(cache.observeVersion('ws-1', 11)).toBe(true);
    expect(cache.get(makeKey())).toBeUndefined();
    expect(cache.knownAclVersion('ws-1')).toBe(11);
  });

  it('getCurrentAclDecisions(aclVersion, entries) returns only unexpired current-version decisions on a fake clock', () => {
    const clock = makeClock(1_000);
    const entries: readonly AclDecisionEntry[] = [
      {
        key: makeKey({ aclVersion: 10, subjectId: 'u1' }),
        level: 'edit',
        storedAt: 0,
        expiresAt: 3_000,
      },
      {
        key: makeKey({ aclVersion: 10, subjectId: 'u2' }),
        level: 'read',
        storedAt: 0,
        expiresAt: 2_000,
      },
      {
        key: makeKey({ aclVersion: 9, subjectId: 'u3' }),
        level: 'manage',
        storedAt: 0,
        expiresAt: 3_000,
      },
      {
        key: makeKey({ aclVersion: 11, subjectId: 'u4' }),
        level: 'manage',
        storedAt: 0,
        expiresAt: 3_000,
      },
    ];

    const at1k = getCurrentAclDecisions(10, entries, { now: clock.now });
    expect(at1k.size).toBe(2);
    expect(at1k.get(JSON.stringify(['ws-1', 10, 'u1', 'page-1']))).toBe('edit');
    expect(at1k.get(JSON.stringify(['ws-1', 10, 'u2', 'page-1']))).toBe('read');
    expect(getCurrentAclDecisions(11, entries, { now: clock.now }).size).toBe(1);

    clock.set(2_000);
    const at2k = getCurrentAclDecisions(10, entries, { now: clock.now });
    expect(at2k.size).toBe(1);
    expect(at2k.get(JSON.stringify(['ws-1', 10, 'u1', 'page-1']))).toBe('edit');
    expect(
      getCurrentAclDecisions(10, entries, { now: clock.now }).has(
        JSON.stringify(['ws-1', 10, 'u3', 'page-1']),
      ),
    ).toBe(false);

    clock.set(3_000);
    expect(getCurrentAclDecisions(10, entries, { now: clock.now }).size).toBe(0);
    expectSyncNotNoteCode(
      () => getCurrentAclDecisions(-1, entries, { now: clock.now }),
      'invalid_acl_version',
    );
  });

  it('cache.get(workspaceId, aclVersion) overload returns only current unexpired namespace decisions on a fake clock', () => {
    const clock = makeClock(0);
    const cache = createAclDecisionCache({ now: clock.now });
    cache.set(makeKey({ subjectId: 'u1' }), 'edit');
    cache.set(makeKey({ subjectId: 'u2' }), 'read');

    const current = cache.get('ws-1', 10);
    expect(current).toBeInstanceOf(Map);
    expect(current.size).toBe(2);
    expect(current.get(JSON.stringify(['u1', 'page-1']))).toBe('edit');
    expect(current.get(JSON.stringify(['u2', 'page-1']))).toBe('read');
    expect(cache.get('ws-1', 11).size).toBe(0);
    expect(cache.get('ws-other', 10).size).toBe(0);

    cache.set(makeKey({ aclVersion: 11, subjectId: 'u3' }), 'comment');
    expect(cache.get('ws-1', 10).size).toBe(0);
    expect(cache.get('ws-1', 11).get(JSON.stringify(['u3', 'page-1']))).toBe('comment');

    clock.set(2_000);
    expect(cache.get('ws-1', 11).size).toBe(0);

    expectSyncNotNoteCode(() => cache.get('', 10), 'invalid_workspace_id');
    expectSyncNotNoteCode(() => cache.get('ws-1', 10.5), 'invalid_acl_version');
  });

  it('expires default TTL entries exactly at storedAt plus 2,000 ms and never earlier', () => {
    const clock = makeClock(0);
    const cache = createAclDecisionCache({ now: clock.now });
    cache.set(makeKey(), 'edit');

    clock.set(1_999);
    expect(cache.get(makeKey())).toBe('edit');
    clock.set(1_999.999);
    expect(cache.get(makeKey())).toBe('edit');
    clock.set(2_000);
    expect(cache.get(makeKey())).toBeUndefined();
  });

  it('accepts ttlMs 3,000 and expires it at exactly 3,000 ms', () => {
    const clock = makeClock(0);
    const cache = createAclDecisionCache({ now: clock.now, ttlMs: 3_000 });
    cache.set(makeKey(), 'edit');
    clock.set(2_999);
    expect(cache.get(makeKey())).toBe('edit');
    clock.set(3_000);
    expect(cache.get(makeKey())).toBeUndefined();
  });

  it('rejects invalid decision cache TTL values with invalid_ttl', () => {
    for (const ttlMs of [
      3_001,
      10_000,
      0,
      -1,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
    ]) {
      expectSyncNotNoteCode(() => createAclDecisionCache({ ttlMs }), 'invalid_ttl');
    }
  });
});

describe('ADR-016 revocation and cache behavior tests 1-6', () => {
  it('cached-edit-invalidated-by-version-advance', async () => {
    const clock = makeClock(0);
    const cache = createAclDecisionCache({ now: clock.now });
    const subject = makeSubject();

    expect(cache.set(makeKey({ aclVersion: 10 }), 'edit')).toBe(true);
    clock.advance(500);

    expect(
      cache.applyInvalidation({
        workspaceId: 'ws-1',
        aclVersion: 11,
        occurredAt: '2026-12-27T00:00:00.500Z',
      }),
    ).toBe(true);
    expect(cache.knownAclVersion('ws-1')).toBe(11);
    expect(cache.get(makeKey({ aclVersion: 11 }))).toBeUndefined();
    expect(cache.get(makeKey({ aclVersion: 10 }))).toBeUndefined();
    expect(cache.set(makeKey({ aclVersion: 10 }), 'edit')).toBe(false);

    let grantReads = 0;
    const store: AclDecisionStore = {
      readWorkspaceAclVersion: () => 11,
      readAclGrants: () => {
        grantReads += 1;
        return { chain: ['none', 'edit'] };
      },
    };
    await expect(cache.resolve(subject, store)).resolves.toBe('none');
    expect(grantReads).toBe(1);
    expect(cache.get(makeKey({ aclVersion: 11 }))).toBe('none');
    expect(cache.get(makeKey({ aclVersion: 10 }))).toBeUndefined();
  });

  it('ttl-expiry-causes-refetch', async () => {
    const clock = makeClock(0);
    const cache = createAclDecisionCache({ now: clock.now });
    const subject = makeSubject();
    let storeVersion = 10;
    let storeLevel: 'edit' | 'none' = 'edit';
    let grantReads = 0;
    let versionReads = 0;

    const store: AclDecisionStore = {
      readWorkspaceAclVersion: () => {
        versionReads += 1;
        return storeVersion;
      },
      readAclGrants: () => {
        grantReads += 1;
        return { chain: [storeLevel] };
      },
    };

    await expect(cache.resolve(subject, store)).resolves.toBe('edit');
    expect(grantReads).toBe(1);

    clock.set(1_999);
    await expect(cache.resolve(subject, store)).resolves.toBe('edit');
    expect(grantReads).toBe(1);

    storeVersion = 11;
    storeLevel = 'none';
    clock.set(2_000);
    await expect(cache.resolve(subject, store)).resolves.toBe('none');
    expect(grantReads).toBe(2);
    expect(cache.knownAclVersion('ws-1')).toBe(11);

    const versionReadsAfterRefetch = versionReads;
    await expect(cache.resolve(subject, store)).resolves.toBe('none');
    expect(grantReads).toBe(2);
    expect(versionReads).toBe(versionReadsAfterRefetch);
  });

  it('refetches after pure same-version TTL expiry while caching negative none decisions', async () => {
    const clock = makeClock(0);
    const cache = createAclDecisionCache({ now: clock.now });
    const subject = makeSubject();
    let grantReads = 0;
    const store: AclDecisionStore = {
      readWorkspaceAclVersion: () => 10,
      readAclGrants: () => {
        grantReads += 1;
        return { chain: ['none'] };
      },
    };

    await expect(cache.resolve(subject, store)).resolves.toBe('none');
    clock.advance(500);
    await expect(cache.resolve(subject, store)).resolves.toBe('none');
    expect(grantReads).toBe(1);

    clock.set(2_000);
    await expect(cache.resolve(subject, store)).resolves.toBe('none');
    expect(grantReads).toBe(2);
  });

  it('version-hint-cap-respects-1000ms', async () => {
    const clock = makeClock(0);
    const hints = createAclVersionHintCache({ now: clock.now });
    hints.set('ws-1', 10);

    clock.set(999);
    expect(hints.get('ws-1')).toBe(10);

    clock.set(1_000);
    expect(hints.get('ws-1')).toBeUndefined();

    let storeVersion = 11;
    let versionReads = 0;
    const store: AclDecisionStore = {
      readWorkspaceAclVersion: () => {
        versionReads += 1;
        return storeVersion;
      },
      readAclGrants: () => ({ chain: ['read'] }),
    };

    const cache = createAclDecisionCache({ now: clock.now });
    const subject = makeSubject();
    const hinted = hints.get(subject.workspaceId);
    const effectiveVersion = hinted ?? (await store.readWorkspaceAclVersion(subject.workspaceId));
    if (hinted === undefined) {
      hints.set(subject.workspaceId, effectiveVersion);
      cache.observeVersion(subject.workspaceId, effectiveVersion);
    }
    expect(effectiveVersion).toBe(11);
    expect(versionReads).toBe(1);
    await expect(cache.resolve(subject, store)).resolves.toBe('read');
    expect(cache.get(makeKey({ aclVersion: 11 }))).toBe('read');

    const zeroTtl = createAclVersionHintCache({ now: clock.now, ttlMs: 0 });
    zeroTtl.set('ws-1', 11);
    expect(zeroTtl.get('ws-1')).toBeUndefined();

    expectSyncNotNoteCode(() => createAclVersionHintCache({ ttlMs: 1_001 }), 'invalid_ttl');
    expectSyncNotNoteCode(() => createAclVersionHintCache({ ttlMs: -1 }), 'invalid_ttl');

    hints.set('ws-1', 12);
    hints.set('ws-1', 11);
    expect(hints.get('ws-1')).toBe(12);
    hints.clear();
    expect(hints.get('ws-1')).toBeUndefined();

    storeVersion = 11;
  });

  it('version hint cache retains high-water mark across TTL expiry until clear()', () => {
    const clock = makeClock(0);
    const hints = createAclVersionHintCache({ now: clock.now });
    hints.set('ws-1', 12);
    clock.set(1_000);
    expect(hints.get('ws-1')).toBeUndefined();

    hints.set('ws-1', 11);
    expect(hints.get('ws-1')).toBeUndefined();

    hints.set('ws-1', 13);
    expect(hints.get('ws-1')).toBe(13);

    hints.clear();
    hints.set('ws-1', 10);
    expect(hints.get('ws-1')).toBe(10);
  });

  it('out-of-order-or-duplicate-broadcast-ignored', () => {
    const clock = makeClock(1_000);
    const cache = createAclDecisionCache({ now: clock.now });
    cache.observeVersion('ws-1', 12);
    cache.set(makeKey({ aclVersion: 12 }), 'edit');

    expect(
      cache.applyInvalidation({
        workspaceId: 'ws-1',
        aclVersion: 11,
        occurredAt: '2099-01-01T00:00:00.000Z',
      }),
    ).toBe(false);
    expect(cache.knownAclVersion('ws-1')).toBe(12);
    expect(cache.get(makeKey({ aclVersion: 12 }))).toBe('edit');

    expect(
      cache.applyInvalidation({
        workspaceId: 'ws-1',
        aclVersion: 12,
        occurredAt: '2000-01-01T00:00:00.000Z',
      }),
    ).toBe(false);
    expect(cache.knownAclVersion('ws-1')).toBe(12);
    expect(cache.get(makeKey({ aclVersion: 12 }))).toBe('edit');

    expect(
      cache.applyInvalidation({
        workspaceId: 'ws-1',
        aclVersion: 13,
        resourceIds: ['page-other'],
        occurredAt: '1999-01-01T00:00:00.000Z',
      }),
    ).toBe(true);
    expect(cache.knownAclVersion('ws-1')).toBe(13);
    expect(cache.get(makeKey({ aclVersion: 12 }))).toBeUndefined();

    for (const aclVersion of [11.5, -1, Number.NaN]) {
      expectSyncNotNoteCode(
        () =>
          cache.applyInvalidation({
            workspaceId: 'ws-1',
            aclVersion,
            occurredAt: '2026-12-27T00:00:00.000Z',
          }),
        'invalid_acl_message',
      );
    }
    expectSyncNotNoteCode(
      () =>
        cache.applyInvalidation({
          workspaceId: '',
          aclVersion: 14,
          occurredAt: '2026-12-27T00:00:00.000Z',
        }),
      'invalid_acl_message',
    );
    expect(cache.knownAclVersion('ws-1')).toBe(13);
  });

  it('reconnect-reconciles-from-postgres', async () => {
    const clock = makeClock(0);
    const cache = createAclDecisionCache({ now: clock.now });
    const subject = makeSubject();
    let storeVersion = 20;
    let storeLevel: 'edit' | 'none' = 'edit';

    const store: AclDecisionStore = {
      readWorkspaceAclVersion: () => storeVersion,
      readAclGrants: () => ({ chain: [storeLevel] }),
    };

    await expect(cache.resolve(subject, store)).resolves.toBe('edit');
    expect(cache.get(makeKey({ aclVersion: 20 }))).toBe('edit');

    storeVersion = 23;
    storeLevel = 'none';
    expect(cache.observeVersion('ws-1', await store.readWorkspaceAclVersion('ws-1'))).toBe(true);
    expect(cache.knownAclVersion('ws-1')).toBe(23);
    expect(cache.get(makeKey({ aclVersion: 20 }))).toBeUndefined();
    await expect(cache.resolve(subject, store)).resolves.toBe('none');
    expect(cache.get(makeKey({ aclVersion: 23 }))).toBe('none');

    expect(cache.observeVersion('ws-1', 21)).toBe(false);
    expect(cache.knownAclVersion('ws-1')).toBe(23);

    const freshCache = createAclDecisionCache({ now: clock.now });
    expect(freshCache.knownAclVersion('ws-1')).toBeUndefined();
    expect(freshCache.get(makeKey({ aclVersion: 23 }))).toBeUndefined();
  });

  describe('race-between-grant-read-and-version-bump-never-returns-cross-version-decision', () => {
    it('(a) discards mismatched v10 candidate and retries cleanly at v11', async () => {
      const clock = makeClock(0);
      const cache = createAclDecisionCache({ now: clock.now });
      let storeVersion = 10;
      let storeLevel: 'edit' | 'none' = 'edit';
      let grantReads = 0;
      let versionReads = 0;

      const store: AclDecisionStore = {
        readWorkspaceAclVersion: () => {
          versionReads += 1;
          return storeVersion;
        },
        readAclGrants: () => {
          grantReads += 1;
          const snapshot = { chain: [storeLevel] };
          if (storeVersion === 10) {
            storeVersion = 11;
            storeLevel = 'none';
          }
          return snapshot;
        },
      };

      await expect(cache.resolve(makeSubject(), store)).resolves.toBe('none');
      expect(grantReads).toBe(2);
      expect(versionReads).toBe(4);
      expect(cache.get(makeKey({ aclVersion: 10 }))).toBeUndefined();
      expect(cache.get(makeKey({ aclVersion: 11 }))).toBe('none');
      expect(cache.knownAclVersion('ws-1')).toBe(11);
    });

    it('(b) discards candidate when invalidation advances known version mid-load', async () => {
      const clock = makeClock(0);
      const cache = createAclDecisionCache({ now: clock.now });
      let storeVersion = 10;
      let storeLevel: 'edit' | 'none' = 'edit';
      let grantReads = 0;

      const store: AclDecisionStore = {
        readWorkspaceAclVersion: () => storeVersion,
        readAclGrants: () => {
          grantReads += 1;
          const snapshot = { chain: [storeLevel] };
          if (storeVersion === 10) {
            cache.applyInvalidation({
              workspaceId: 'ws-1',
              aclVersion: 11,
              occurredAt: '2026-12-27T00:00:01.000Z',
            });
            storeVersion = 11;
            storeLevel = 'none';
          }
          return snapshot;
        },
      };

      await expect(cache.resolve(makeSubject(), store)).resolves.toBe('none');
      expect(grantReads).toBe(2);
      expect(cache.get(makeKey({ aclVersion: 10 }))).toBeUndefined();
      expect(cache.get(makeKey({ aclVersion: 11 }))).toBe('none');
    });

    it('(c) exhausts bounded retry budget on perpetual version mismatch and never caches stale allow', async () => {
      const clock = makeClock(0);
      const cache = createAclDecisionCache({ now: clock.now });
      cache.set(makeKey({ aclVersion: 10 }), 'edit');
      expect(cache.get(makeKey({ aclVersion: 10 }))).toBe('edit');

      cache.observeVersion('ws-1', 11);
      expect(cache.get(makeKey({ aclVersion: 10 }))).toBeUndefined();
      expect(cache.get(makeKey({ aclVersion: 11 }))).toBeUndefined();

      let nextVersion = 100;
      let grantReads = 0;
      let versionReads = 0;
      const store: AclDecisionStore = {
        readWorkspaceAclVersion: () => {
          versionReads += 1;
          nextVersion += 1;
          return nextVersion;
        },
        readAclGrants: () => {
          grantReads += 1;
          return { chain: ['manage'] };
        },
      };

      const error = await expectNotNoteCode(
        cache.resolve(makeSubject(), store),
        'acl_version_unstable',
      );
      expect(error).toBeInstanceOf(NotNoteError);
      expect(grantReads).toBe(3);
      expect(versionReads).toBe(6);
      for (const version of [10, 11, 100, 101, 102, 103, 104, 105, 106]) {
        expect(cache.get(makeKey({ aclVersion: version }))).toBeUndefined();
      }
      expect(cache.knownAclVersion('ws-1')).toBe(11);
    });

    it('(d) fails closed on store version read rejection with original cause', async () => {
      const clock = makeClock(0);
      const cache = createAclDecisionCache({ now: clock.now });
      const sentinel = new Error('version store unavailable');
      const store: AclDecisionStore = {
        readWorkspaceAclVersion: () => Promise.reject(sentinel),
        readAclGrants: () => ({ chain: ['manage'] }),
      };

      const error = await expectNotNoteCode(
        cache.resolve(makeSubject(), store),
        'acl_store_read_failed',
      );
      expect(error.cause).toBe(sentinel);
      expect(cache.get(makeKey({ aclVersion: 10 }))).toBeUndefined();
      expect(cache.knownAclVersion('ws-1')).toBeUndefined();
    });

    it('(d) fails closed on grant read rejection on first attempt with original cause', async () => {
      const clock = makeClock(0);
      const cache = createAclDecisionCache({ now: clock.now });
      const sentinel = new Error('grants store unavailable');
      const store: AclDecisionStore = {
        readWorkspaceAclVersion: () => 10,
        readAclGrants: () => Promise.reject(sentinel),
      };

      const error = await expectNotNoteCode(
        cache.resolve(makeSubject(), store),
        'acl_store_read_failed',
      );
      expect(error.cause).toBe(sentinel);
      expect(cache.get(makeKey({ aclVersion: 10 }))).toBeUndefined();
    });

    it('(d) fails closed on grant read rejection after an earlier mismatched attempt', async () => {
      const clock = makeClock(0);
      const cache = createAclDecisionCache({ now: clock.now });
      const sentinel = new Error('grants store failed on retry');
      let versionReads = 0;
      const store: AclDecisionStore = {
        readWorkspaceAclVersion: () => {
          versionReads += 1;
          return versionReads === 1 ? 10 : 11;
        },
        readAclGrants: () => {
          if (versionReads === 2) {
            return { chain: ['edit'] };
          }
          return Promise.reject(sentinel);
        },
      };

      const error = await expectNotNoteCode(
        cache.resolve(makeSubject(), store),
        'acl_store_read_failed',
      );
      expect(error.cause).toBe(sentinel);
      expect(cache.get(makeKey({ aclVersion: 10 }))).toBeUndefined();
      expect(cache.get(makeKey({ aclVersion: 11 }))).toBeUndefined();
    });

    it('(d) fails closed on invalid store numeric versions', async () => {
      const clock = makeClock(0);
      for (const badVersion of [Number.NaN, Number.POSITIVE_INFINITY, -1, 10.5]) {
        const cache = createAclDecisionCache({ now: clock.now });
        const store: AclDecisionStore = {
          readWorkspaceAclVersion: () => badVersion,
          readAclGrants: () => ({ chain: ['manage'] }),
        };
        await expectNotNoteCode(cache.resolve(makeSubject(), store), 'acl_store_read_failed');
        expect(cache.knownAclVersion('ws-1')).toBeUndefined();
      }
    });
  });
});

describe('ACL decision cache keying, tenancy, and validation', () => {
  it('isolates namespaces across workspaces', () => {
    const clock = makeClock(0);
    const cache = createAclDecisionCache({ now: clock.now });
    const keyA = makeKey({ workspaceId: 'wsA', aclVersion: 10 });
    const keyB = makeKey({ workspaceId: 'wsB', aclVersion: 10 });
    cache.set(keyA, 'manage');
    cache.set(keyB, 'edit');

    cache.observeVersion('wsA', 11);
    expect(cache.get(keyA)).toBeUndefined();
    expect(cache.get(keyB)).toBe('edit');
    expect(cache.knownAclVersion('wsB')).toBe(10);
  });

  it('discriminates subjects and resources within one version namespace', () => {
    const clock = makeClock(0);
    const cache = createAclDecisionCache({ now: clock.now });
    cache.set(makeKey({ subjectId: 'u1', resourceId: 'r1' }), 'read');
    cache.set(makeKey({ subjectId: 'u2', resourceId: 'r1' }), 'comment');
    cache.set(makeKey({ subjectId: 'u1', resourceId: 'r2' }), 'edit');
    cache.set(makeKey({ subjectId: 'u2', resourceId: 'r2' }), 'none');

    expect(cache.get(makeKey({ subjectId: 'u1', resourceId: 'r1' }))).toBe('read');
    expect(cache.get(makeKey({ subjectId: 'u2', resourceId: 'r1' }))).toBe('comment');
    expect(cache.get(makeKey({ subjectId: 'u1', resourceId: 'r2' }))).toBe('edit');
    expect(cache.get(makeKey({ subjectId: 'u2', resourceId: 'r2' }))).toBe('none');
  });

  it('avoids collisions for separator-containing identifiers', () => {
    const clock = makeClock(0);
    const cache = createAclDecisionCache({ now: clock.now });
    const keyA: AclDecisionKey = {
      workspaceId: 'a:1',
      aclVersion: 1,
      subjectId: 'b',
      resourceId: 'c',
    };
    const keyB: AclDecisionKey = {
      workspaceId: 'a',
      aclVersion: 1,
      subjectId: '1:b',
      resourceId: 'c',
    };
    cache.set(keyA, 'read');
    cache.set(keyB, 'manage');
    expect(cache.get(keyA)).toBe('read');
    expect(cache.get(keyB)).toBe('manage');

    const quotedA = makeKey({ workspaceId: 'w:"x"', subjectId: '[1]', resourceId: 'r' });
    const quotedB = makeKey({ workspaceId: 'w:', subjectId: '"x":[1]', resourceId: 'r' });
    cache.set(quotedA, 'comment');
    cache.set(quotedB, 'edit');
    expect(cache.get(quotedA)).toBe('comment');
    expect(cache.get(quotedB)).toBe('edit');
  });

  it('refreshes same-version entries on set and refuses stale writes after version advance', () => {
    const clock = makeClock(0);
    const cache = createAclDecisionCache({ now: clock.now });
    const key = makeKey({ aclVersion: 5 });
    cache.set(key, 'edit');
    clock.set(1_500);
    expect(cache.set(key, 'edit')).toBe(true);
    clock.set(3_499);
    expect(cache.get(key)).toBe('edit');
    clock.set(3_500);
    expect(cache.get(key)).toBeUndefined();

    cache.observeVersion('ws-1', 6);
    expect(cache.set(key, 'edit')).toBe(false);
    expect(cache.get(key)).toBeUndefined();

    cache.set(makeKey({ aclVersion: 6, resourceId: 'page-mutable' }), 'read');
    expect(cache.get(makeKey({ aclVersion: 6, resourceId: 'page-mutable' }))).toBe('read');
  });

  it('fails closed when injected clock returns NaN on set or get', () => {
    let clockValue = 0;
    const cache = createAclDecisionCache({ now: () => clockValue });
    expect(cache.set(makeKey(), 'edit')).toBe(true);
    clockValue = Number.NaN;
    expect(cache.get(makeKey())).toBeUndefined();

    const nanCache = createAclDecisionCache({ now: () => Number.NaN });
    expect(nanCache.set(makeKey(), 'edit')).toBe(false);
    expect(nanCache.get(makeKey())).toBeUndefined();
  });

  it('clear() empties entries and known versions', () => {
    const cache = createAclDecisionCache();
    cache.set(makeKey(), 'edit');
    cache.clear();
    expect(cache.knownAclVersion('ws-1')).toBeUndefined();
    cache.observeVersion('ws-1', 10);
    expect(cache.get(makeKey())).toBeUndefined();
  });

  it('validates workspaceId, key strings, and versions with NotNoteError codes', async () => {
    const cache = createAclDecisionCache();
    expectSyncNotNoteCode(() => cache.get(makeKey({ workspaceId: '' })), 'invalid_workspace_id');
    expectSyncNotNoteCode(
      () => cache.set(makeKey({ workspaceId: '' }), 'edit'),
      'invalid_workspace_id',
    );
    expectSyncNotNoteCode(() => cache.observeVersion('', 1), 'invalid_workspace_id');
    expectSyncNotNoteCode(() => cache.knownAclVersion(''), 'invalid_workspace_id');

    expectSyncNotNoteCode(() => cache.get(makeKey({ subjectId: '' })), 'invalid_acl_key');
    expectSyncNotNoteCode(() => cache.set(makeKey({ resourceId: '' }), 'edit'), 'invalid_acl_key');
    await expectNotNoteCode(
      cache.resolve(makeSubject({ resourceId: '' }), makeStaticStore(1, { chain: [] })),
      'invalid_acl_key',
    );
    await expectNotNoteCode(
      cache.resolve(makeSubject({ workspaceId: '' }), makeStaticStore(1, { chain: [] })),
      'invalid_workspace_id',
    );

    for (const badVersion of [1.5, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      expectSyncNotNoteCode(
        () => cache.get(makeKey({ aclVersion: badVersion })),
        'invalid_acl_version',
      );
      expectSyncNotNoteCode(
        () => cache.set(makeKey({ aclVersion: badVersion }), 'edit'),
        'invalid_acl_version',
      );
      expectSyncNotNoteCode(() => cache.observeVersion('ws-1', badVersion), 'invalid_acl_version');
      const hints = createAclVersionHintCache();
      expectSyncNotNoteCode(() => hints.set('ws-1', badVersion), 'invalid_acl_version');
      expectSyncNotNoteCode(() => hints.get(''), 'invalid_workspace_id');
    }
  });
});

describe('parseAclInvalidationMessage', () => {
  it('parses minimal message with exact keys and omits resourceIds', () => {
    const parsed = parseAclInvalidationMessage({
      workspaceId: 'w',
      aclVersion: 0,
      occurredAt: '2026-12-27T00:00:00.000Z',
    });
    expect(parsed).toEqual({
      workspaceId: 'w',
      aclVersion: 0,
      occurredAt: '2026-12-27T00:00:00.000Z',
    });
    expect('resourceIds' in parsed).toBe(false);
    expect(Object.keys(parsed)).toEqual(['workspaceId', 'aclVersion', 'occurredAt']);
  });

  it('copies resourceIds array and ignores extra unknown fields', () => {
    const ids = ['r1'];
    const parsed = parseAclInvalidationMessage({
      workspaceId: 'w',
      aclVersion: 4,
      resourceIds: ids,
      occurredAt: '2026-12-27T00:00:00.000Z',
      extraField: 'ignored',
    });
    expect(Object.keys(parsed)).toEqual(['workspaceId', 'aclVersion', 'resourceIds', 'occurredAt']);
    ids.push('r2');
    expect(parsed.resourceIds).toEqual(['r1']);
    expect(parsed.resourceIds).not.toBe(ids);
  });

  it('rejects malformed messages with invalid_acl_message', () => {
    const invalidInputs: readonly unknown[] = [
      null,
      undefined,
      [],
      'text',
      { workspaceId: '', aclVersion: 1, occurredAt: '2026-12-27T00:00:00.000Z' },
      { workspaceId: 'w', aclVersion: 1.5, occurredAt: '2026-12-27T00:00:00.000Z' },
      { workspaceId: 'w', aclVersion: -1, occurredAt: '2026-12-27T00:00:00.000Z' },
      { workspaceId: 'w', aclVersion: 1 },
      { workspaceId: 'w', aclVersion: 1, occurredAt: 123 },
      {
        workspaceId: 'w',
        aclVersion: 1,
        resourceIds: [123],
        occurredAt: '2026-12-27T00:00:00.000Z',
      },
    ];
    for (const input of invalidInputs) {
      expectSyncNotNoteCode(() => parseAclInvalidationMessage(input), 'invalid_acl_message');
    }
  });
});

describe('resolve cache hit and store integration', () => {
  it('serves warm unexpired hit without reading store and reloads after version advance', async () => {
    const clock = makeClock(0);
    const cache: AclDecisionCache = createAclDecisionCache({ now: clock.now });
    let grantReads = 0;
    let currentLevel: 'edit' | 'read' = 'edit';
    let currentVersion = 10;
    const store: AclDecisionStore = {
      readWorkspaceAclVersion: async () => currentVersion,
      readAclGrants: async (_workspaceId, _subjectId, _resourceId) => {
        grantReads += 1;
        return { chain: [currentLevel] };
      },
    };

    await expect(cache.resolve(makeSubject(), store)).resolves.toBe('edit');
    await expect(cache.resolve(makeSubject(), store)).resolves.toBe('edit');
    expect(grantReads).toBe(1);

    currentVersion = 11;
    currentLevel = 'read';
    cache.applyInvalidation({
      workspaceId: 'ws-1',
      aclVersion: 11,
      occurredAt: '2026-12-27T00:00:00.000Z',
    });
    await expect(cache.resolve(makeSubject(), store)).resolves.toBe('read');
    expect(grantReads).toBe(2);
  });
});
