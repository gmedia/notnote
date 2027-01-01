// @vitest-environment jsdom
import { act, createElement as h } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, describe, expect, it } from 'vitest';
import { RelationEditor } from '../src/components/relation-editor.js';
import type { RelationEditorProps } from '../src/components/relation-editor.js';
import type { RelationEditorClient } from '../src/relation-model.js';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const roots: Root[] = [];
const containers: HTMLDivElement[] = [];

afterEach(async () => {
  for (const root of roots.splice(0)) await act(async () => root.unmount());
  for (const container of containers.splice(0)) container.remove();
});

function props(client: RelationEditorClient): RelationEditorProps {
  const draft = { text: '', labels: [], links: [] };
  return {
    column: {
      name: 'Links',
      type: 'relation',
      position: 0,
      config: { dataSourceId: 'target-ds', limit: 'many' },
    },
    cell: {
      rowId: 'r1',
      rowLabel: 'One',
      column: 'Links',
      draft,
      initial: draft,
      error: null,
      focusRequest: 0,
    },
    options: [],
    client,
    onDraft: () => undefined,
    onFinish: () => undefined,
    onCancel: () => undefined,
  };
}

async function renderEditor(client: RelationEditorClient): Promise<HTMLDivElement> {
  const container = document.createElement('div');
  document.body.appendChild(container);
  containers.push(container);
  const root = createRoot(container);
  roots.push(root);
  await act(async () => root.render(h(RelationEditor, props(client))));
  await act(async () => {
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
  });
  return container;
}

const emptyPage = async () => ({ rows: [], nextOffset: null });

describe('RelationEditor when the target is unavailable', () => {
  it('shows the target error without an endless search', async () => {
    const clients: RelationEditorClient[] = [
      { listDatabases: async () => [], listRowsPage: emptyPage },
      {
        listDatabases: async () => {
          throw new Error('The server is down');
        },
        listRowsPage: emptyPage,
      },
    ];
    for (const client of clients) {
      const host = await renderEditor(client);
      expect(host.querySelector('[data-testid="relation-target-error"]')).not.toBeNull();
      expect(host.textContent).not.toContain('Searching...');
    }
  });
});
