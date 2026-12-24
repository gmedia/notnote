import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const REVIEW = fileURLToPath(new URL('./review.mjs', import.meta.url));

// Built at run time so the gate does not flag this file.
const LEAK = `export const token = 'ghp_${'a'.repeat(36)}';\n`;

const ENV = {
  ...process.env,
  CLAIM_REMOTE: 'origin',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_AUTHOR_NAME: 'lab',
  GIT_AUTHOR_EMAIL: 'lab@example.invalid',
  GIT_COMMITTER_NAME: 'lab',
  GIT_COMMITTER_EMAIL: 'lab@example.invalid',
};

const GH_STUB = `#!${process.execPath}
const { appendFileSync, readFileSync } = require('node:fs');
const { join } = require('node:path');
const args = process.argv.slice(2);
appendFileSync(join(__dirname, 'calls'), JSON.stringify(args) + '\\n');
const { pr, comments } = JSON.parse(readFileSync(join(__dirname, 'state.json'), 'utf8'));
if (args[0] === 'pr' && args[1] === 'view') {
  process.stdout.write(JSON.stringify(args.at(-1) === 'comments' ? { comments } : pr));
}
// GitHub answers 404 when this endpoint gets a GraphQL node ID.
if (args[0] === 'api' && !/\\/issues\\/comments\\/\\d+$/.test(args[3])) process.exit(1);
`;

/** A pull request branch in a throwaway clone, with a fake gh first on the PATH. */
function openPullRequest(t, { added = 'export const ok = 1;\n', comments = [] } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'notnote-review-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const origin = join(dir, 'origin');
  const repo = join(dir, 'repo');
  const git = (cwd, ...args) => execFileSync('git', args, { cwd, env: ENV, stdio: 'pipe' });
  git(dir, 'init', '-q', '-b', 'main', origin);
  git(origin, 'commit', '-q', '--allow-empty', '-m', 'base');
  git(dir, 'clone', '-q', origin, repo);
  git(repo, 'switch', '-q', '-c', 'feat/x');
  writeFileSync(join(repo, 'change.ts'), added);
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'change');

  const bin = join(dir, 'bin');
  const pr = {
    number: 1,
    title: 'change',
    body: '',
    headRefName: 'feat/x',
    baseRefName: 'main',
    labels: [],
    files: [{ path: 'change.ts', additions: 1, deletions: 0 }],
  };
  mkdirSync(bin);
  writeFileSync(join(bin, 'gh'), GH_STUB, { mode: 0o755 });
  writeFileSync(join(bin, 'calls'), '');
  writeFileSync(join(bin, 'state.json'), JSON.stringify({ pr, comments }));

  return {
    review: (...args) =>
      spawnSync(process.execPath, [REVIEW, '--pr', '1', ...args], {
        cwd: repo,
        encoding: 'utf8',
        env: { ...ENV, PATH: `${bin}${delimiter}${process.env.PATH}` },
      }),
    calls: () =>
      readFileSync(join(bin, 'calls'), 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line)),
  };
}

describe('review gate', () => {
  it('passes a clean change', (t) => {
    const { review } = openPullRequest(t);
    const result = review('--base', 'main', '--gate');
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /verdict: pass/);
  });

  it('blocks a committed token', (t) => {
    const { review } = openPullRequest(t, { added: LEAK });
    const result = review('--base', 'main', '--gate');
    assert.equal(result.status, 1);
    assert.match(result.stdout, /blocker secret:github-token: change\.ts/);
    assert.doesNotMatch(result.stdout + result.stderr, /ghp_a/);
  });

  it('compares with the base of the pull request when --base is left out', (t) => {
    const { review } = openPullRequest(t, { added: LEAK });
    const result = review('--gate');
    assert.equal(result.status, 1);
    assert.match(result.stdout, /blocker secret:github-token/);
  });

  it('scans a diff larger than the default process buffer', (t) => {
    const padding = `// ${'x'.repeat(1000)}\n`.repeat(2000);
    const { review } = openPullRequest(t, { added: `${padding}${LEAK}` });
    const result = review('--base', 'main', '--gate');
    assert.equal(result.status, 1);
    assert.match(result.stdout, /blocker secret:github-token/);
  });

  it('fails instead of passing when the diff cannot be read', (t) => {
    const { review } = openPullRequest(t, { added: LEAK });
    const result = review('--base', '', '--gate');
    assert.equal(result.status, 1);
    assert.match(result.stderr, /cannot read the diff/);
  });
});

describe('review comment', () => {
  it('posts a comment and a label on the first review', (t) => {
    const { review, calls } = openPullRequest(t);
    const result = review('--base', 'main', '--comment');
    assert.equal(result.status, 0, result.stderr);
    assert.ok(calls().some((args) => args[0] === 'pr' && args[1] === 'comment'));
    assert.ok(calls().some((args) => args[1] === 'edit' && args.includes('review:pass')));
  });

  it('updates the earlier comment through its numeric ID', (t) => {
    const { review, calls } = openPullRequest(t, {
      comments: [
        {
          id: 'IC_kwDOExample',
          url: 'https://github.com/example/repo/pull/1#issuecomment-123',
          body: '<!-- notnote-review -->\nold report',
        },
      ],
    });
    const result = review('--base', 'main', '--comment');
    assert.equal(result.status, 0, result.stderr);
    assert.ok(calls().some((args) => args[0] === 'api' && args[3].endsWith('/comments/123')));
    assert.ok(calls().every((args) => args[1] !== 'comment'));
    assert.ok(calls().some((args) => args[1] === 'edit' && args.includes('review:pass')));
  });
});
