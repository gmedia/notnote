import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { findCodeBlocks, listCodeBlocks, type CodeBlock } from '../src/code-blocks';
import type { Files } from './zip-helpers';

vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs')>();
  return { ...fs, readFileSync: vi.fn(fs.readFileSync) };
});

const G = '0'.repeat(32);
const N = '99998888777766665555444433332222';
const E = '1'.repeat(32);
const D = '22223333444455556666777788889999';

const EX_IN =
  "<pre id='b1' class='code'><code class='language-Python'>print(&quot;hi&quot;)</code></pre>" +
  "<pre class='code'><code class='language-Plain Text'>plain</code></pre>";

function B(id: string | null, language: string | null, text: string | null): CodeBlock {
  return { id, language, text };
}

const decoy = "<pre class='code'><code>decoy</code></pre>";
const FILES: Files = {
  [`Guide ${G}.html`]: `<title>Guide</title>${EX_IN}`,
  [`Sub/Notes ${N}.html`]: "<pre class='code'><code class='language-C++'>x</code></pre>",
  [`Sub/Empty ${E}.html`]: '<p>none</p>',
  [`Tasks ${D}.html`]: `<title>Tasks</title>${decoy}`,
  [`Tasks ${D}.csv`]: 'Name\n',
  'index.html': `<title>Index</title>${decoy}`,
  [`__MACOSX/Guide ${G}.html`]: `<title>Guide</title>${decoy}`,
  '.DS_Store': 'metadata',
};

let parent = '';
let folder = '';

beforeEach(() => {
  parent = mkdtempSync(join(tmpdir(), 'notnote-code-blocks-reads-'));
  folder = join(parent, 'export');
  mkdirSync(folder, { recursive: true });
  for (const [name, content] of Object.entries(FILES)) {
    const file = join(folder, name);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, content);
  }
  vi.mocked(readFileSync).mockClear();
});

afterEach(() => {
  rmSync(parent, { recursive: true, force: true });
});

it('reads each ordinary page HTML once (including codeless pages) and zero decoy files', () => {
  const result = listCodeBlocks(folder);

  expect(result).toEqual({
    pages: [
      {
        title: 'Guide',
        id: G,
        folder: '',
        blocks: [B('b1', 'python', 'print("hi")'), B(null, 'plain text', 'plain')],
      },
      { title: 'Notes', id: N, folder: 'Sub', blocks: [B(null, 'c++', 'x')] },
    ],
    pagesRead: 3,
  });
  expect(vi.mocked(readFileSync)).toHaveBeenCalledTimes(3);
  const readPaths = vi
    .mocked(readFileSync)
    .mock.calls.map(([path]) => relative(folder, String(path)))
    .sort();
  expect(readPaths).toEqual(
    [`Guide ${G}.html`, `Sub/Empty ${E}.html`, `Sub/Notes ${N}.html`].sort(),
  );
});

it('handles repeated Python code blocks within the 2,000 ms budget', () => {
  const html = '<pre class="code"><code class="language-Python">x</code></pre>'.repeat(50_000);
  const expected = Array.from({ length: 50_000 }, () => B(null, 'python', 'x'));

  const cold = findCodeBlocks(html);
  expect(cold).toHaveLength(50_000);
  for (const block of cold) {
    expect(block).toEqual(B(null, 'python', 'x'));
  }

  for (let run = 0; run < 3; run += 1) {
    const startedAt = performance.now();
    const result = findCodeBlocks(html);
    const elapsed = performance.now() - startedAt;
    expect(result).toEqual(expected);
    expect(elapsed).toBeLessThan(2_000);
  }
}, 20_000);

it('handles deeply nested spans inside code within the 2,000 ms budget', () => {
  const html =
    '<pre class="code"><code>' +
    '<span>'.repeat(50_000) +
    'x' +
    '</span>'.repeat(50_000) +
    '</code></pre>';
  const expected = [B(null, null, 'x')];

  expect(findCodeBlocks(html)).toEqual(expected);

  for (let run = 0; run < 3; run += 1) {
    const startedAt = performance.now();
    const result = findCodeBlocks(html);
    const elapsed = performance.now() - startedAt;
    expect(result).toEqual(expected);
    expect(elapsed).toBeLessThan(2_000);
  }
}, 20_000);

it('skips repeated non-qualifying pre blocks within the 2,000 ms budget', () => {
  const html = '<pre class="other"><code>bad</code></pre>'.repeat(50_000);

  expect(findCodeBlocks(html)).toEqual([]);

  for (let run = 0; run < 3; run += 1) {
    const startedAt = performance.now();
    const result = findCodeBlocks(html);
    const elapsed = performance.now() - startedAt;
    expect(result).toEqual([]);
    expect(elapsed).toBeLessThan(2_000);
  }
}, 20_000);
