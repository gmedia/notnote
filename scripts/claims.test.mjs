import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { isExpired, overlaps, scopeOf } from './claims.mjs';

const CLAIMS = fileURLToPath(new URL('./claims.mjs', import.meta.url));

const minutesAgo = (minutes) => new Date(Date.now() - minutes * 60_000).toISOString();

/** A clone with its own bare remote, so no test can reach the real claims or issues. */
function claimLab(t) {
  const dir = mkdtempSync(join(tmpdir(), 'notnote-claims-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const remote = join(dir, 'remote.git');
  const repo = join(dir, 'repo');
  const env = {
    ...process.env,
    CLAIM_REMOTE: 'origin',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: 'lab',
    GIT_AUTHOR_EMAIL: 'lab@example.invalid',
    GIT_COMMITTER_NAME: 'lab',
    GIT_COMMITTER_EMAIL: 'lab@example.invalid',
  };
  // CI sets this, and label sync would then edit issues in the real repository.
  delete env.GITHUB_REPOSITORY;

  const git = (cwd, args, input) =>
    execFileSync('git', args, { cwd, env, input, encoding: 'utf8', stdio: 'pipe' }).trim();
  git(dir, ['init', '-q', '--bare', remote]);
  git(dir, ['init', '-q', repo]);
  git(repo, ['remote', 'add', 'origin', remote]);

  const run = (...args) =>
    spawnSync(process.execPath, [CLAIMS, ...args], { cwd: repo, env, encoding: 'utf8' });

  return {
    run,
    claim: (issue, agent, paths) =>
      run('claim', '--issue', String(issue), '--agent', agent, '--paths', paths),
    plant(issue, agent, paths, leaseUntil) {
      const claim = JSON.stringify({ issue, agent, write_set: paths, lease_until: leaseUntil });
      const blob = git(repo, ['hash-object', '-w', '--stdin'], claim);
      const tree = git(repo, ['mktree'], `100644 blob ${blob}\tclaim.json\n`);
      const commit = git(repo, ['commit-tree', tree, '-m', 'claim']);
      git(repo, ['push', '-q', 'origin', `${commit}:refs/claims/issue-${issue}`]);
    },
    holder: (issue) =>
      JSON.parse(git(remote, ['show', `refs/claims/issue-${issue}:claim.json`])).agent,
  };
}

describe('scopeOf', () => {
  it('reduces a recursive glob to its directory prefix', () => {
    assert.equal(scopeOf('packages/notion-import/**'), 'packages/notion-import');
  });

  it('keeps an exact file path intact', () => {
    assert.equal(scopeOf('pnpm-lock.yaml'), 'pnpm-lock.yaml');
  });

  it('stops at the first wildcard', () => {
    assert.equal(scopeOf('apps/*/src/**'), 'apps');
  });

  it('strips a leading dot slash', () => {
    assert.equal(scopeOf('./packages/shared'), 'packages/shared');
  });
});

describe('overlaps', () => {
  it('detects a file inside a recursive glob', () => {
    assert.equal(overlaps('packages/editor/src/index.ts', 'packages/editor/**'), true);
  });

  it('detects a nested glob inside a broader glob', () => {
    assert.equal(overlaps('packages/editor/**', 'packages/**'), true);
  });

  it('treats sibling directories as independent', () => {
    assert.equal(overlaps('packages/editor/**', 'packages/db-engine/**'), false);
  });

  it('does not confuse a prefix with a longer sibling name', () => {
    assert.equal(overlaps('packages/ui/**', 'packages/ui-kit/**'), false);
  });

  it('treats two distinct files in one directory as independent', () => {
    assert.equal(overlaps('packages/shared/src/a.ts', 'packages/shared/src/b.ts'), false);
  });

  it('treats a root glob as conflicting with everything', () => {
    assert.equal(overlaps('**', 'apps/web/**'), true);
  });

  it('flags the lockfile against an unrelated package glob', () => {
    assert.equal(overlaps('pnpm-lock.yaml', 'packages/editor/**'), false);
  });

  it('flags the lockfile against a root glob', () => {
    assert.equal(overlaps('pnpm-lock.yaml', '**'), true);
  });
});

describe('isExpired', () => {
  it('treats a malformed lease as expired', () => {
    assert.equal(isExpired({ lease_until: 'not-a-date' }), true);
  });

  it('treats a future lease as live', () => {
    assert.equal(isExpired({ lease_until: minutesAgo(-60) }), false);
  });
});

describe('grace period', () => {
  it('refuses another agent until it ends', (t) => {
    const lab = claimLab(t);
    lab.plant(1, 'alpha-1', ['apps/web/**'], minutesAgo(10));
    const result = lab.claim(1, 'beta-1', 'docs/**');
    assert.equal(result.status, 1);
    assert.match(result.stderr, /alpha-1/);
    assert.equal(lab.holder(1), 'alpha-1');
  });

  it('lets the holder claim the issue again', (t) => {
    const lab = claimLab(t);
    lab.plant(1, 'alpha-1', ['apps/web/**'], minutesAgo(10));
    const result = lab.claim(1, 'alpha-1', 'apps/web/**');
    assert.equal(result.status, 0, result.stderr);
    assert.equal(lab.run('list').stdout.startsWith('#1 active agent=alpha-1'), true);
  });

  it('lets another agent take over once it ends', (t) => {
    const lab = claimLab(t);
    lab.plant(1, 'alpha-1', ['apps/web/**'], minutesAgo(31));
    const result = lab.claim(1, 'beta-1', 'docs/**');
    assert.equal(result.status, 0, result.stderr);
    assert.equal(lab.holder(1), 'beta-1');
  });

  it('keeps the write_set reserved until it ends', (t) => {
    const lab = claimLab(t);
    lab.plant(1, 'alpha-1', ['apps/web/**'], minutesAgo(10));
    const result = lab.claim(2, 'beta-1', 'apps/web/src/**');
    assert.equal(result.status, 1);
    assert.match(result.stderr, /#1 \(alpha-1\): apps\/web\/src\/\*\* overlaps apps\/web\/\*\*/);
  });

  it('frees the write_set once it ends', (t) => {
    const lab = claimLab(t);
    lab.plant(1, 'alpha-1', ['apps/web/**'], minutesAgo(31));
    const result = lab.claim(2, 'beta-1', 'apps/web/src/**');
    assert.equal(result.status, 0, result.stderr);
  });

  it('stops a late heartbeat once another agent holds the paths', (t) => {
    const lab = claimLab(t);
    lab.plant(1, 'alpha-1', ['apps/web/**'], minutesAgo(31));
    assert.equal(lab.claim(2, 'beta-1', 'apps/web/src/**').status, 0);
    const result = lab.run('heartbeat', '--issue', '1', '--agent', 'alpha-1');
    assert.equal(result.status, 1);
    assert.match(result.stderr, /#2 \(beta-1\)/);
  });

  it('still renews a lapsed lease whose paths are free', (t) => {
    const lab = claimLab(t);
    lab.plant(1, 'alpha-1', ['apps/web/**'], minutesAgo(31));
    const result = lab.run('heartbeat', '--issue', '1', '--agent', 'alpha-1');
    assert.equal(result.status, 0, result.stderr);
    assert.match(lab.run('list').stdout, /#1 active agent=alpha-1/);
  });

  it('shows as its own state in the claim list', (t) => {
    const lab = claimLab(t);
    lab.plant(1, 'alpha-1', ['apps/web/**'], minutesAgo(10));
    lab.plant(2, 'beta-1', ['docs/**'], minutesAgo(31));
    const { stdout } = lab.run('list');
    assert.match(stdout, /#1 grace agent=alpha-1/);
    assert.match(stdout, /#2 expired agent=beta-1/);
  });

  it('delays gc, which accepts a different length', (t) => {
    const lab = claimLab(t);
    lab.plant(1, 'alpha-1', ['apps/web/**'], minutesAgo(10));
    lab.plant(2, 'beta-1', ['docs/**'], minutesAgo(31));
    assert.doesNotMatch(lab.run('gc').stdout, /#1/);
    assert.match(lab.run('gc').stdout, /would reclaim #2/);
    assert.match(lab.run('gc', '--grace', '5').stdout, /would reclaim #1/);
  });
});
