import { expect } from '@playwright/test';
import type { APIRequestContext, Browser, BrowserContext, Locator, Page } from '@playwright/test';
import { randomBytes, randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import * as Y from 'yjs';
import { pgAdminUrl, webOrigin } from './stack-config.ts';

/** A page of its own workspace. Other suites expect that alice has none, so it has its own owner. */
export interface SeededPage {
  readonly owner: string;
  readonly workspaceId: string;
  readonly pageId: string;
  readonly updatesPath: string;
}

const auth = (subject: string) => ({ authorization: `Bearer stub:${subject}` });

export async function seedPage(request: APIRequestContext): Promise<SeededPage> {
  const owner = `blocks-${randomBytes(4).toString('hex')}`;
  const post = async (path: string, data: Record<string, unknown>): Promise<string> => {
    const response = await request.post(path, { headers: auth(owner), data });
    expect(response.status()).toBe(201);
    return ((await response.json()) as { id: string }).id;
  };
  const workspaceId = await post('/v1/workspaces', { name: owner, slug: owner });
  const pagesPath = `/v1/workspaces/${workspaceId}/pages`;
  const pageId = await post(pagesPath, { title: 'Blocks', parentId: null });
  return { owner, workspaceId, pageId, updatesPath: `${pagesPath}/${pageId}/updates` };
}

export interface Member {
  readonly subject: string;
  /** Sets what the member may do with the page. */
  setLevel(level: 'read' | 'edit' | 'manage'): Promise<void>;
}

export async function addMember(request: APIRequestContext, seed: SeededPage): Promise<Member> {
  // A UUID subject is used as the user id.
  const subject = randomUUID();
  const pool = new Pool({ connectionString: pgAdminUrl, max: 1 });
  try {
    await pool.query('INSERT INTO users (id, oidc_subject, display_name) VALUES ($1, $2, $3)', [
      subject,
      subject,
      'Member',
    ]);
    await pool.query('INSERT INTO memberships (workspace_id, user_id) VALUES ($1, $2)', [
      seed.workspaceId,
      subject,
    ]);
  } finally {
    await pool.end();
  }
  const url = `/v1/workspaces/${seed.workspaceId}/pages/${seed.pageId}/grants/${subject}`;
  const setLevel = async (level: string): Promise<void> => {
    const response = await request.put(url, { headers: auth(seed.owner), data: { level } });
    expect(response.status()).toBe(200);
  };
  return { subject, setLevel };
}

export async function removeWorkspace({ workspaceId }: SeededPage): Promise<void> {
  const pool = new Pool({ connectionString: pgAdminUrl, max: 1 });
  try {
    await pool.query('DELETE FROM workspaces WHERE id = $1', [workspaceId]);
  } finally {
    await pool.end();
  }
}

export const editorOf = (page: Page): Locator =>
  page.locator('[data-testid="content-editor"] .ProseMirror');
export const statusOf = (page: Page): Locator => page.getByTestId('content-status');

export async function openSeeded(page: Page, seed: SeededPage): Promise<void> {
  await page.goto('/');
  await page.getByLabel('Stub user subject').fill(seed.owner);
  await page.getByRole('button', { name: 'Switch user', exact: true }).click();
  await expect(page.locator('#workspace-switcher')).toHaveValue(seed.workspaceId);
  await page.locator(`#treeitem-${seed.pageId}`).click();
}

/** Opens the page in the editor and waits until live sync works. */
export async function openEditor(page: Page, seed: SeededPage): Promise<Locator> {
  await openSeeded(page, seed);
  const editor = editorOf(page);
  await expect(editor).toHaveAttribute('contenteditable', 'true');
  await expect(page.getByTestId('collab-status')).toHaveText('Live sync', { timeout: 15_000 });
  return editor;
}

export async function save(page: Page): Promise<void> {
  await page.getByRole('button', { name: 'Save content', exact: true }).click();
  await expect(statusOf(page)).toHaveText('Saved');
}

/** Types `/query` and chooses the highlighted command, which must be the expected one. */
export async function runSlash(page: Page, query: string, command: string): Promise<void> {
  await page.keyboard.type(`/${query}`);
  await expect(page.locator(`[data-command="${command}"]`)).toHaveAttribute(
    'data-highlighted',
    'true',
  );
  await page.keyboard.press('Enter');
  await expect(page.getByTestId('slash-menu')).toHaveCount(0);
}

/** The document as the server has it. */
export async function storedDoc(request: APIRequestContext, seed: SeededPage): Promise<Y.Doc> {
  const url = `${seed.updatesPath}?limit=500`;
  const response = await request.get(url, { headers: auth(seed.owner) });
  expect(response.status()).toBe(200);
  const { updates } = (await response.json()) as { updates: { update: string }[] };
  const doc = new Y.Doc();
  for (const { update } of updates) Y.applyUpdate(doc, Buffer.from(update, 'base64'));
  return doc;
}

export async function storedXml(request: APIRequestContext, seed: SeededPage): Promise<string> {
  return (await storedDoc(request, seed)).getXmlFragment('content').toString();
}

export async function storeDoc(
  request: APIRequestContext,
  seed: SeededPage,
  doc: Y.Doc,
): Promise<void> {
  const update = Buffer.from(Y.encodeStateAsUpdate(doc)).toString('base64');
  const response = await request.post(seed.updatesPath, {
    headers: auth(seed.owner),
    data: { update },
  });
  expect(response.status()).toBe(201);
}

export interface JsonNode {
  readonly type: string;
  readonly attrs?: Readonly<Record<string, string | number | boolean>>;
  readonly content?: readonly (JsonNode | string)[];
}

export function xmlElement({ type, attrs = {}, content = [] }: JsonNode): Y.XmlElement {
  const element = new Y.XmlElement<Record<string, unknown>>(type);
  for (const [name, value] of Object.entries(attrs)) element.setAttribute(name, value);
  element.insert(
    0,
    content.map((child) => (typeof child === 'string' ? new Y.XmlText(child) : xmlElement(child))),
  );
  return element as Y.XmlElement;
}

export function docOf(...blocks: readonly JsonNode[]): Y.Doc {
  const doc = new Y.Doc();
  doc.getXmlFragment('content').insert(0, blocks.map(xmlElement));
  return doc;
}

export async function newTab(browser: Browser): Promise<{ context: BrowserContext; page: Page }> {
  const context = await browser.newContext({ baseURL: webOrigin });
  return { context, page: await context.newPage() };
}

/** The text of the blocks at the top of the page. */
export async function topBlocks(page: Page): Promise<string[]> {
  return editorOf(page)
    .locator(':scope > *')
    .evaluateAll((elements) => elements.map((element) => element.textContent ?? ''));
}
