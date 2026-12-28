import { join } from 'node:path';
import type { Page } from '@playwright/test';
import { build } from 'vite';
import { webDir, webOrigin } from './stack-config.ts';

export interface HarnessBoardSnapshot {
  readonly status: string | null;
  readonly total: string | null;
  readonly cards: readonly string[];
  readonly options: readonly string[];
  readonly text: string;
  readonly dbOptions: readonly string[];
}

export interface HarnessPanelProps {
  readonly workspaceId: string;
  readonly subject: string;
}

declare global {
  interface Window {
    __boardHarness?: {
      mount(props: HarnessPanelProps): HarnessBoardSnapshot;
      rerender(props: HarnessPanelProps): HarnessBoardSnapshot;
    };
  }
}

const HARNESS_PATHNAME = '/board-harness.html';
const virtualEntryPath = join(webDir, '__board_harness_entry__.tsx');

const ENTRY_CODE = `
import { createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { flushSync } from 'react-dom';
import { DatabasePanel } from './src/components/database-panel.tsx';

const container = document.getElementById('harness-root');
if (container === null) throw new Error('Missing harness root element');
const root = createRoot(container);

function readText(el) {
  return el ? el.textContent || '' : '';
}

function readBoard() {
  const board = container.querySelector('[data-testid="database-board"]');
  const statusEl = container.querySelector('[data-testid="board-status"]');
  const totalEl = container.querySelector('[data-testid="board-total-count"]');
  const selectEl = container.querySelector('[data-testid="board-group-select"]');
  const cards = Array.from(container.querySelectorAll('[data-testid="board-card"]')).map(
    (el) => el.textContent || '',
  );
  const options = selectEl
    ? Array.from(selectEl.querySelectorAll('option')).map((o) => o.getAttribute('value') || '')
    : [];
  const dbOptions = Array.from(
    container.querySelectorAll('#database-select option'),
  ).map((o) => o.getAttribute('value') || '');
  return {
    status: statusEl ? statusEl.getAttribute('data-state') : null,
    total: totalEl ? totalEl.textContent : null,
    cards,
    options,
    text: readText(board),
    dbOptions,
  };
}

window.__boardHarness = {
  mount(props) {
    flushSync(() => {
      root.render(createElement(DatabasePanel, props));
    });
    return readBoard();
  },
  rerender(props) {
    flushSync(() => {
      root.render(createElement(DatabasePanel, props));
    });
    return readBoard();
  },
};
`;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function extractChunkCode(result: unknown): string {
  const results = Array.isArray(result) ? result : [result];
  for (const entry of results) {
    if (!isRecord(entry) || !Array.isArray(entry['output'])) continue;
    for (const item of entry['output']) {
      if (isRecord(item) && item['type'] === 'chunk' && typeof item['code'] === 'string') {
        return item['code'];
      }
    }
  }
  throw new Error('Board harness bundle produced no JS chunk');
}

let cachedBundle: Promise<string> | null = null;

function getHarnessScript(): Promise<string> {
  cachedBundle ??= build({
    configFile: false,
    root: webDir,
    logLevel: 'silent',
    mode: 'production',
    define: {
      'process.env.NODE_ENV': JSON.stringify('production'),
    },
    plugins: [
      {
        name: 'notnote-board-harness-entry',
        resolveId(source: string) {
          return source === virtualEntryPath ? virtualEntryPath : null;
        },
        load(id: string) {
          return id === virtualEntryPath ? ENTRY_CODE : null;
        },
      },
    ],
    build: {
      write: false,
      target: 'es2022',
      lib: {
        entry: virtualEntryPath,
        formats: ['iife'],
        name: 'NotNoteBoardHarness',
        fileName: () => 'board-harness.js',
      },
    },
  }).then(extractChunkCode);
  return cachedBundle;
}

export async function openBoardHarness(page: Page): Promise<void> {
  const script = (await getHarnessScript()).replaceAll('</script', '<\\/script');
  const html = `<!doctype html><html><head><meta charset="utf-8"><title>Board harness</title></head><body><div id="harness-root"></div><script>${script}</script></body></html>`;
  await page.route(`${webOrigin}${HARNESS_PATHNAME}`, async (route) => {
    await route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: html });
  });
  await page.goto(`${webOrigin}${HARNESS_PATHNAME}`);
  await page.waitForFunction(() => window.__boardHarness !== undefined, undefined, {
    timeout: 15_000,
  });
}

export async function mountHarness(
  page: Page,
  props: HarnessPanelProps,
): Promise<HarnessBoardSnapshot> {
  return page.evaluate((nextProps) => {
    const harness = window.__boardHarness;
    if (!harness) throw new Error('Harness not initialized');
    return harness.mount(nextProps);
  }, props);
}

export async function rerenderHarness(
  page: Page,
  props: HarnessPanelProps,
): Promise<HarnessBoardSnapshot> {
  return page.evaluate((nextProps) => {
    const harness = window.__boardHarness;
    if (!harness) throw new Error('Harness not initialized');
    return harness.rerender(nextProps);
  }, props);
}
