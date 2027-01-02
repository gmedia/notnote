// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { getSchema } from '@tiptap/core';
import type { Editor, JSONContent } from '@tiptap/core';
import * as Y from 'yjs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PageReader } from '../../src/components/editor/page-reader.js';
import { SchemaGuard, inspectDocument, storeSchemaVersion } from '../../src/editor/schema-guard.js';
import type { Incompatibility } from '../../src/editor/schema-guard.js';
import { SCHEMA_VERSION, documentSchema } from '../../src/editor/schema.js';
import { doc, h, other, p } from './documents.js';
import { bytesOf, closePages, copyOf, openPage, pageOf, xmlOf } from './yjs-pages.js';

/** What a tab that was opened before version 4 has in its memory. */
vi.mock('../../src/editor/schema.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/editor/schema.js')>();
  const added = ['tableOfContents', 'breadcrumb', 'equation', 'video', 'audio', 'pdf'];
  const documentExtensions = actual.documentExtensions.filter(({ name }) => !added.includes(name));
  const schema = getSchema(documentExtensions);
  return {
    ...actual,
    SCHEMA_VERSION: 3,
    NODE_NAMES: actual.NODE_NAMES.filter((name) => !added.includes(name)),
    documentExtensions,
    documentSchema: () => schema,
  };
});

afterEach(closePages);

const URL_A = 'https://example.com/a';
const NEW_BLOCKS: readonly (readonly [string, JSONContent])[] = [
  ['tableOfContents', other('tableOfContents')()],
  ['breadcrumb', other('breadcrumb')()],
  ['equation', other('equation', { expression: 'x^2' })()],
  ['video', other('video', { src: URL_A, caption: 'Tour' })()],
  ['audio', other('audio', { src: URL_A })()],
  ['pdf', other('pdf', { src: URL_A, name: 'a.pdf' })()],
];

describe('a tab of version 3', () => {
  it('is what this file has', () => {
    expect(SCHEMA_VERSION).toBe(3);
    expect(documentSchema().nodes['equation']).toBeUndefined();
    expect(documentSchema().nodes['bookmark']).toBeDefined();
  });

  it.each(NEW_BLOCKS)('reads a page with the new block %s, and keeps it', (name, block) => {
    const page = pageOf(doc(h(1, 'Title'), block, p('after')));
    storeSchemaVersion(page, 4);
    const before = bytesOf(page);
    const reason = inspectDocument(page);
    expect(reason).not.toBeNull();
    if (reason === null) return;

    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    const host = document.createElement('div');
    const root = createRoot(host);
    const fragment = page.getXmlFragment('content');
    act(() => root.render(createElement(PageReader, { fragment, reason })));
    const notice = host.querySelector('[data-testid="content-newer-version"]');
    expect(notice?.textContent).toContain('newer version of NotNote');
    const reader = host.querySelector('[data-testid="content-reader"]');
    expect(reader?.textContent).toContain('Title');
    expect(reader?.textContent).toContain('after');
    expect(reader?.innerHTML).toContain(`Unknown block "${name}"`.replaceAll('"', '&quot;'));
    expect(reader?.querySelector('[contenteditable="true"]')).toBeNull();
    act(() => root.unmount());
    expect(bytesOf(page)).toBe(before);
  });

  it.each([
    ['video', other('video', { src: URL_A, caption: 'Tour' })()],
    ['equation', other('equation', { expression: 'x^2' })()],
  ])('stops at a new block %s without a version key', (name, block) => {
    const page = pageOf(doc(h(1, 'Title'), block, p('after')));
    expect(inspectDocument(page)).toEqual({ kind: 'content', name });
  });

  it('closes its editor before a new block from another tab arrives', () => {
    const page = pageOf(doc(p('mine')));
    let editor: Editor | undefined = openPage(page);
    let reason: Incompatibility | null = null;
    const guard = new SchemaGuard(page, (found) => {
      reason = found;
      editor?.destroy();
      editor = undefined;
    });
    const newer = copyOf(page);
    storeSchemaVersion(newer, 4);
    const equation = pageOf(doc(other('equation', { expression: 'x^2' })()));
    const [added] = equation.getXmlFragment('content').toArray();
    newer.getXmlFragment('content').insert(1, [(added as Y.XmlElement).clone()]);
    Y.applyUpdate(page, Y.encodeStateAsUpdate(newer), 'remote');
    expect(reason).not.toBeNull();
    expect(editor).toBeUndefined();
    expect(xmlOf(page)).toContain('<equation expression="x^2"></equation>');
    guard.stop();
  });

  it('also stops where version 4 only changed a text', () => {
    const page = pageOf(doc(p('old')));
    expect(inspectDocument(page)).toBeNull();
    storeSchemaVersion(page, 4);
    expect(inspectDocument(page)).toEqual({ kind: 'version', version: 4 });
  });
});
