import { expect, test } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';
import { randomBytes, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { Pool } from 'pg';
import { gridOf, leaveRow } from './database-cells.ts';
import { apiOrigin, pgAdminUrl } from './stack-config.ts';
import {
  chooseWorkspace,
  openDatabases,
  switchStubUser,
  workspaceOption,
} from './shell-helpers.ts';
import { viewTab } from './view-tabs.ts';

const workspacesToClean: string[] = [];
const usersToClean: string[] = [];

test.afterEach(async () => {
  const ids = workspacesToClean.splice(0);
  const users = usersToClean.splice(0);
  if (ids.length === 0 && users.length === 0) return;
  const pool = new Pool({ connectionString: pgAdminUrl, max: 1 });
  try {
    if (ids.length > 0) {
      await pool.query('DELETE FROM workspaces WHERE id = ANY($1::uuid[])', [ids]);
    }
    if (users.length > 0) {
      await pool.query('DELETE FROM users WHERE id = ANY($1::uuid[])', [users]);
    }
  } finally {
    await pool.end();
  }
});

const auth = (subject = 'alice') => ({ authorization: `Bearer stub:${subject}` });

async function seed<T>(path: string, body: unknown, status = 201, subject = 'alice'): Promise<T> {
  const res = await fetch(`${apiOrigin}${path}`, {
    method: 'POST',
    headers: { ...auth(subject), 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  expect(res.status, `POST ${path} -> ${res.status}: ${text}`).toBe(status);
  return JSON.parse(text) as T;
}

async function seedWorkspace(): Promise<string> {
  const slug = `ws-rel-${randomBytes(4).toString('hex')}`;
  const { id } = await seed<{ id: string }>('/v1/workspaces', { name: slug, slug });
  workspacesToClean.push(id);
  return id;
}

async function seedDatabase(
  wsId: string,
  title: string,
  properties: ReadonlyArray<{ name: string; type: string }>,
): Promise<{ id: string; dataSourceId: string }> {
  return seed<{ id: string; dataSourceId: string }>(`/v1/workspaces/${wsId}/databases`, {
    title,
    properties,
  });
}

async function seedRow(
  wsId: string,
  dsId: string,
  values: Record<string, unknown>,
): Promise<{ id: string; pageId: string }> {
  return seed<{ id: string; pageId: string }>(`/v1/workspaces/${wsId}/data-sources/${dsId}/rows`, {
    values,
  });
}

async function addMember(wsId: string, name: string): Promise<string> {
  const userId = randomUUID().toLowerCase();
  const pool = new Pool({ connectionString: pgAdminUrl, max: 1 });
  try {
    await pool.query('INSERT INTO users (id, oidc_subject, display_name) VALUES ($1, $2, $3)', [
      userId,
      `stub:${userId}`,
      name,
    ]);
    await pool.query('INSERT INTO memberships (workspace_id, user_id) VALUES ($1, $2)', [
      wsId,
      userId,
    ]);
  } finally {
    await pool.end();
  }
  usersToClean.push(userId);
  return userId;
}

async function seedView(wsId: string, dsId: string, name: string): Promise<void> {
  await seed(`/v1/workspaces/${wsId}/data-sources/${dsId}/views`, {
    name,
    config: { filters: [], sorts: [] },
  });
}

async function openAs(page: Page, wsId: string, subject = 'alice'): Promise<void> {
  await page.goto('/');
  await expect(page.getByRole('heading', { name: 'NotNote', exact: true })).toBeVisible();
  await switchStubUser(page, subject);
  await expect(workspaceOption(page, wsId)).toHaveCount(1);
  await chooseWorkspace(page, wsId);
  await openDatabases(page);
}

async function selectDatabase(page: Page, dsId: string, rowCount: string): Promise<Locator> {
  const panel = page.locator('section[aria-label="Databases"]');
  await panel.locator('#database-select').selectOption(dsId);
  await expect(panel.getByTestId('db-rows-count')).toHaveText(rowCount);
  return panel;
}

function tableOf(panel: Locator): Locator {
  return panel.locator('table[aria-label="Database rows"]');
}

function cellOf(panel: Locator, rowTitle: string, column: string): Locator {
  return tableOf(panel)
    .locator('tbody tr', { hasText: rowTitle })
    .locator(`td[data-column="${column}"]`);
}

async function addColumn(
  panel: Locator,
  name: string,
  type: string,
  configure?: () => Promise<void>,
): Promise<void> {
  const nameInput = panel.getByTestId('add-existing-column-name');
  await nameInput.fill(name);
  await panel.getByTestId('add-existing-column-type').selectOption(type);
  if (configure !== undefined) await configure();
  await panel.getByTestId('add-existing-column-submit').click();
  await expect(tableOf(panel).locator('thead th').getByText(name, { exact: true })).toBeVisible();
  await expect(panel.getByTestId('add-existing-column-error')).toHaveCount(0);
  await expect(nameInput).toHaveValue('');
}

async function openRelationEditor(page: Page, cell: Locator, name: string): Promise<Locator> {
  await cell.focus();
  await page.keyboard.press('Enter');
  const input = cell.getByLabel(`Edit ${name}`, { exact: true });
  await expect(input).toBeFocused();
  return input;
}

test('links two databases with rollups, removes a link, updates after deleting a target row and exports CSV', async ({
  page,
}) => {
  const wsId = await seedWorkspace();
  const customers = await seedDatabase(wsId, 'Customers', [
    { name: 'Name', type: 'title' },
    { name: 'Notes', type: 'text' },
  ]);
  const invoices = await seedDatabase(wsId, 'Invoices', [
    { name: 'Name', type: 'title' },
    { name: 'Amount', type: 'number' },
  ]);
  await seedRow(wsId, customers.dataSourceId, { Name: 'Alice', Notes: 'a note' });
  await seedRow(wsId, invoices.dataSourceId, { Name: 'Inv 1', Amount: 10 });
  await seedRow(wsId, invoices.dataSourceId, { Name: 'Inv 2', Amount: 20 });

  await openAs(page, wsId);
  const panel = await selectDatabase(page, customers.dataSourceId, '1');

  await addColumn(panel, 'Invoices', 'relation', async () => {
    await panel.getByLabel('Database to link to').selectOption(invoices.dataSourceId);
    await panel.getByLabel('Relation limit').selectOption('many');
  });
  const addRollup = async (name: string, property: string, fn: string): Promise<void> => {
    await addColumn(panel, name, 'rollup', async () => {
      await expect(
        panel.getByLabel('Relation column').locator('option[value="Invoices"]'),
      ).toHaveCount(1);
      await panel.getByLabel('Relation column').selectOption('Invoices');
      await expect(
        panel.getByLabel('Linked column').locator(`option[value="${property}"]`),
      ).toHaveCount(1);
      await panel.getByLabel('Linked column').selectOption(property);
      await expect(
        panel.getByLabel('Rollup function').locator(`option[value="${fn}"]`),
      ).toHaveCount(1);
      await panel.getByLabel('Rollup function').selectOption(fn);
    });
  };
  await addRollup('Total', 'Amount', 'sum');
  await addRollup('Count', 'Name', 'count');
  await addRollup('Average', 'Amount', 'average');
  const filterNames = await panel.getByLabel('Filter property').locator('option').allTextContents();
  expect(filterNames).not.toContain('Total');
  expect(filterNames).not.toContain('Count');
  expect(filterNames).not.toContain('Average');

  const relationCell = cellOf(panel, 'Alice', 'Invoices');
  const editor = await openRelationEditor(page, relationCell, 'Invoices');
  await editor.fill('Inv');
  await relationCell.getByRole('option', { name: 'Inv 1', exact: true }).click();
  await relationCell.getByRole('option', { name: 'Inv 2', exact: true }).click();
  await leaveRow(panel);
  await expect(relationCell).toContainText('Inv 1');
  await expect(relationCell).toContainText('Inv 2');
  await expect(cellOf(panel, 'Alice', 'Total')).toHaveText('30');
  await expect(cellOf(panel, 'Alice', 'Count')).toHaveText('2');
  await expect(cellOf(panel, 'Alice', 'Average')).toHaveText('15');

  const downloaded = page.waitForEvent('download');
  await panel.getByRole('button', { name: 'Export CSV', exact: true }).click();
  const csv = await readFile(await (await downloaded).path(), 'utf8');
  expect(csv).toContain('"Inv 1, Inv 2",30,2,15');

  const editorAgain = await openRelationEditor(page, relationCell, 'Invoices');
  await expect(editorAgain).toBeFocused();
  await relationCell.getByRole('button', { name: 'Remove link to Inv 2', exact: true }).click();
  await leaveRow(panel);
  await expect(relationCell).toContainText('Inv 1');
  await expect(relationCell).not.toContainText('Inv 2');
  await expect(cellOf(panel, 'Alice', 'Total')).toHaveText('10');
  await expect(cellOf(panel, 'Alice', 'Count')).toHaveText('1');
  await expect(cellOf(panel, 'Alice', 'Average')).toHaveText('10');

  await selectDatabase(page, invoices.dataSourceId, '2');
  const invoiceRow = tableOf(panel).locator('tbody tr', { hasText: 'Inv 1' });
  await invoiceRow.getByTestId('delete-row-button').click();
  await panel.getByTestId('confirm-delete-row').click();
  await expect(panel.getByTestId('db-rows-count')).toHaveText('1');

  await selectDatabase(page, customers.dataSourceId, '1');
  const emptyRelation = cellOf(panel, 'Alice', 'Invoices');
  await expect(emptyRelation).not.toContainText('Inv 1');
  await expect(emptyRelation).not.toContainText('Inv 2');
  await expect(cellOf(panel, 'Alice', 'Total')).toHaveText('0');
  await expect(cellOf(panel, 'Alice', 'Count')).toHaveText('0');
  const average = cellOf(panel, 'Alice', 'Average');
  await expect(average).toHaveText('-');
  await expect(average.locator('[data-missing="true"]')).toHaveAttribute(
    'title',
    /No value to compute/,
  );
});

test('links a database to itself with a limit, shows both time columns read-only and offers API filter operators', async ({
  page,
}) => {
  const wsId = await seedWorkspace();
  const customers = await seedDatabase(wsId, 'Customers', [
    { name: 'Name', type: 'title' },
    { name: 'Notes', type: 'text' },
  ]);
  for (const name of ['Alice', 'Bob', 'Carol']) {
    await seedRow(wsId, customers.dataSourceId, { Name: name, Notes: `note ${name}` });
  }

  await openAs(page, wsId);
  const panel = await selectDatabase(page, customers.dataSourceId, '3');

  await addColumn(panel, 'Related', 'relation', async () => {
    await panel.getByLabel('Database to link to').selectOption(customers.dataSourceId);
    await panel.getByLabel('Relation limit').selectOption('one');
  });

  const related = cellOf(panel, 'Alice', 'Related');
  await openRelationEditor(page, related, 'Related');
  await expect(related.getByTestId('relation-limit')).toHaveText('0 of 1 links');
  await related.getByRole('option', { name: 'Bob', exact: true }).click();
  await leaveRow(panel);
  await expect(related).toContainText('Bob');
  await expect(related).not.toContainText('Carol');

  await openRelationEditor(page, related, 'Related');
  await expect(related.getByTestId('relation-chosen')).toContainText('Bob');
  await related.getByRole('option', { name: 'Carol', exact: true }).click();
  await leaveRow(panel);
  await expect(related).toContainText('Carol');
  await expect(related).not.toContainText('Bob');

  await related.getByRole('button', { name: 'Carol', exact: true }).click();
  await expect(page.getByTestId('breadcrumb-current')).toHaveText('Carol');
  await expect(page.getByTestId('page-title')).toHaveValue('Carol');
  await page.getByTestId('breadcrumb-database').click();
  await expect(panel).toBeVisible();
  await expect(cellOf(panel, 'Alice', 'Related')).toContainText('Carol');

  await addColumn(panel, 'Created', 'created_time');
  await addColumn(panel, 'Edited', 'last_edited_time');
  for (const column of ['Created', 'Edited']) {
    const cell = cellOf(panel, 'Alice', column);
    await expect(cell).toHaveAttribute('aria-readonly', 'true');
    await expect(cell.locator('time')).toHaveCount(1);
    await expect(cell.locator('time')).toHaveAttribute('dateTime', /^\d{4}-\d{2}-\d{2}T/);
    const rawTime = await cell.locator('time').getAttribute('dateTime');
    expect(await cell.textContent()).not.toBe(rawTime);
    await cell.focus();
    await page.keyboard.press('Enter');
    await expect(cell.locator('input, textarea')).toHaveCount(0);
  }

  await panel.getByLabel('Filter property').selectOption('Created');
  await expect(panel.getByLabel('Filter operator').locator('option')).toHaveText([
    'equals',
    'greater than',
    'greater than or equal to',
    'less than',
    'less than or equal to',
    'within',
  ]);
  await panel.getByLabel('Filter operator').selectOption('within');
  await expect(panel.locator('#filter-value')).toHaveJSProperty('tagName', 'SELECT');
  await expect(
    panel.locator('#filter-value').locator('option').filter({ hasText: 'This week' }),
  ).toHaveCount(1);

  await panel.getByLabel('Filter property').selectOption('Related');
  await expect(panel.getByLabel('Filter operator').locator('option')).toHaveText([
    'contains',
    'is empty',
    'is not empty',
  ]);
  await expect(panel.locator('#filter-value')).toHaveJSProperty('tagName', 'SELECT');
  await expect(
    panel.locator('#filter-value').locator('option').filter({ hasText: 'Carol' }),
  ).toHaveCount(1);
});

test('hides linked rows and rollup numbers that another user may not see', async ({ page }) => {
  const wsId = await seedWorkspace();
  const bobId = await addMember(wsId, 'Bob');
  const customers = await seedDatabase(wsId, 'Customers', [{ name: 'Name', type: 'title' }]);
  const invoices = await seedDatabase(wsId, 'Invoices', [
    { name: 'Name', type: 'title' },
    { name: 'Amount', type: 'number' },
  ]);
  const alice = await seedRow(wsId, customers.dataSourceId, { Name: 'Alice' });
  const secret = await seedRow(wsId, invoices.dataSourceId, {
    Name: 'Secret invoice',
    Amount: 50,
  });
  await seed(`/v1/workspaces/${wsId}/data-sources/${customers.dataSourceId}/properties`, {
    name: 'Invoices',
    type: 'relation',
    config: { dataSourceId: invoices.dataSourceId },
  });
  for (const [name, fn] of [
    ['Sum', 'sum'],
    ['Count', 'count'],
    ['Average', 'average'],
  ] as const) {
    await seed(`/v1/workspaces/${wsId}/data-sources/${customers.dataSourceId}/properties`, {
      name,
      type: 'rollup',
      config: { relation: 'Invoices', property: 'Amount', function: fn },
    });
  }
  const patch = await fetch(
    `${apiOrigin}/v1/workspaces/${wsId}/data-sources/${customers.dataSourceId}/rows/${alice.id}`,
    {
      method: 'PATCH',
      headers: { ...auth(), 'content-type': 'application/json' },
      body: JSON.stringify({ values: { Invoices: [secret.id] } }),
    },
  );
  expect(patch.ok).toBe(true);
  const grant = await fetch(
    `${apiOrigin}/v1/workspaces/${wsId}/databases/${invoices.id}/grants/${bobId}`,
    {
      method: 'PUT',
      headers: { ...auth(), 'content-type': 'application/json' },
      body: JSON.stringify({ level: 'none' }),
    },
  );
  expect(grant.ok).toBe(true);

  await openAs(page, wsId, bobId);
  const panel = await selectDatabase(page, customers.dataSourceId, '1');
  const relation = cellOf(panel, 'Alice', 'Invoices');
  await expect(relation).not.toContainText('Secret invoice');
  await expect(relation.getByTestId('relation-hidden')).toHaveText('+1 hidden');
  await expect(relation.getByTestId('relation-hidden')).toHaveAttribute(
    'title',
    '1 linked row you cannot see',
  );
  await expect(cellOf(panel, 'Alice', 'Sum')).toHaveText('0');
  await expect(cellOf(panel, 'Alice', 'Count')).toHaveText('0');
  const average = cellOf(panel, 'Alice', 'Average');
  await expect(average).toHaveText('-');
  await expect(average.locator('[data-missing="true"]')).toHaveAttribute(
    'title',
    /No value to compute/,
  );

  const editor = await openRelationEditor(page, relation, 'Invoices');
  await expect(editor).toBeFocused();
  await expect(relation.getByTestId('relation-editor-hidden')).toHaveText('+1 hidden');
  await expect(relation.getByTestId('relation-target-error')).toContainText(
    'The linked database is not available',
  );
  await expect(relation.getByText('Searching...')).toHaveCount(0);
  await expect(gridOf(panel)).not.toContainText('Secret invoice');
});

test('keeps hidden links when a user changes the visible links', async ({ page }) => {
  const wsId = await seedWorkspace();
  const bobId = await addMember(wsId, 'Bob');
  const customers = await seedDatabase(wsId, 'Customers', [{ name: 'Name', type: 'title' }]);
  const invoices = await seedDatabase(wsId, 'Invoices', [
    { name: 'Name', type: 'title' },
    { name: 'Amount', type: 'number' },
  ]);
  const customer = await seedRow(wsId, customers.dataSourceId, { Name: 'Alice' });
  const visible = await seedRow(wsId, invoices.dataSourceId, { Name: 'Visible', Amount: 10 });
  const hidden = await seedRow(wsId, invoices.dataSourceId, { Name: 'Hidden', Amount: 50 });
  const extra = await seedRow(wsId, invoices.dataSourceId, { Name: 'Extra', Amount: 20 });
  await seed(`/v1/workspaces/${wsId}/data-sources/${customers.dataSourceId}/properties`, {
    name: 'Invoices',
    type: 'relation',
    config: { dataSourceId: invoices.dataSourceId },
  });
  await seed(`/v1/workspaces/${wsId}/data-sources/${customers.dataSourceId}/properties`, {
    name: 'Total',
    type: 'rollup',
    config: { relation: 'Invoices', property: 'Amount', function: 'sum' },
  });
  const patch = await fetch(
    `${apiOrigin}/v1/workspaces/${wsId}/data-sources/${customers.dataSourceId}/rows/${customer.id}`,
    {
      method: 'PATCH',
      headers: { ...auth(), 'content-type': 'application/json' },
      body: JSON.stringify({ values: { Invoices: [visible.id, hidden.id] } }),
    },
  );
  expect(patch.ok).toBe(true);
  const grant = await fetch(
    `${apiOrigin}/v1/workspaces/${wsId}/pages/${hidden.pageId}/grants/${bobId}`,
    {
      method: 'PUT',
      headers: { ...auth(), 'content-type': 'application/json' },
      body: JSON.stringify({ level: 'none' }),
    },
  );
  expect(grant.ok).toBe(true);

  await openAs(page, wsId, bobId);
  const panel = await selectDatabase(page, customers.dataSourceId, '1');
  const relation = cellOf(panel, 'Alice', 'Invoices');
  await expect(relation).toContainText('Visible');
  await expect(relation.getByTestId('relation-hidden')).toHaveText('+1 hidden');
  await expect(cellOf(panel, 'Alice', 'Total')).toHaveText('10');

  await openRelationEditor(page, relation, 'Invoices');
  await relation.getByRole('button', { name: 'Remove link to Visible', exact: true }).click();
  await relation.getByRole('option', { name: 'Extra', exact: true }).click();
  await leaveRow(panel);
  await expect(relation).toContainText('Extra');
  await expect(relation).not.toContainText('Visible');
  await expect(relation.getByTestId('relation-hidden')).toHaveText('+1 hidden');
  await expect(cellOf(panel, 'Alice', 'Total')).toHaveText('20');

  const stored = await fetch(
    `${apiOrigin}/v1/workspaces/${wsId}/data-sources/${customers.dataSourceId}/rows/${customer.id}`,
    { headers: auth() },
  );
  expect(stored.ok).toBe(true);
  const body = (await stored.json()) as {
    values: { Invoices: { items: { rowId: string }[]; hiddenCount: number } };
  };
  expect(body.values.Invoices.hiddenCount).toBe(0);
  expect(body.values.Invoices.items.map(({ rowId }) => rowId).sort()).toEqual(
    [hidden.id, extra.id].sort(),
  );
});

test('reaches every linked row label with the keyboard in the table and row head', async ({
  page,
}) => {
  const wsId = await seedWorkspace();
  const customers = await seedDatabase(wsId, 'Customers', [{ name: 'Name', type: 'title' }]);
  const alice = await seedRow(wsId, customers.dataSourceId, { Name: 'Alice' });
  const bob = await seedRow(wsId, customers.dataSourceId, { Name: 'Bob' });
  const carol = await seedRow(wsId, customers.dataSourceId, { Name: 'Carol' });
  await seed(`/v1/workspaces/${wsId}/data-sources/${customers.dataSourceId}/properties`, {
    name: 'Related',
    type: 'relation',
    config: { dataSourceId: customers.dataSourceId },
  });
  const patch = await fetch(
    `${apiOrigin}/v1/workspaces/${wsId}/data-sources/${customers.dataSourceId}/rows/${alice.id}`,
    {
      method: 'PATCH',
      headers: { ...auth(), 'content-type': 'application/json' },
      body: JSON.stringify({ values: { Related: [bob.id, carol.id] } }),
    },
  );
  expect(patch.ok).toBe(true);

  await openAs(page, wsId);
  const panel = await selectDatabase(page, customers.dataSourceId, '3');
  const relation = cellOf(panel, 'Alice', 'Related');
  const bobButton = relation.getByRole('button', { name: 'Bob', exact: true });
  const carolButton = relation.getByRole('button', { name: 'Carol', exact: true });
  await expect(bobButton).toBeVisible();
  await expect(carolButton).toBeVisible();

  await relation.focus();
  await page.keyboard.press('Tab');
  await expect(bobButton).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(carolButton).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page.getByTestId('breadcrumb-current')).toHaveText('Carol');
  await page.getByTestId('breadcrumb-database').click();
  await expect(panel).toBeVisible();

  const tableRelation = cellOf(panel, 'Alice', 'Related');
  await tableRelation.focus();
  await page.keyboard.press('Tab');
  await expect(tableRelation.getByRole('button', { name: 'Bob', exact: true })).toBeFocused();
  await page.keyboard.press('Space');
  await expect(page.getByTestId('breadcrumb-current')).toHaveText('Bob');
  await page.getByTestId('breadcrumb-database').click();
  await expect(panel).toBeVisible();

  const aliceRow = tableOf(panel).locator('tbody tr', { hasText: 'Alice' });
  await expect(aliceRow).toHaveCount(1);
  await cellOf(panel, 'Alice', 'Name').hover();
  await aliceRow.locator('.nn-open-row').click();
  const side = page.getByRole('complementary', { name: 'Open row', exact: true });
  await expect(side).toBeVisible();
  const sideRelation = side
    .getByRole('grid', { name: 'Properties', exact: true })
    .locator('td[data-column="Related"]');
  await sideRelation.focus();
  await page.keyboard.press('Tab');
  await expect(sideRelation.getByRole('button', { name: 'Bob', exact: true })).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(sideRelation.getByRole('button', { name: 'Carol', exact: true })).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page.getByTestId('breadcrumb-current')).toHaveText('Carol');
});

test('keeps a pending add-column request and draft across database switches', async ({ page }) => {
  const wsId = await seedWorkspace();
  const first = await seedDatabase(wsId, 'First', [{ name: 'Name', type: 'title' }]);
  const second = await seedDatabase(wsId, 'Second', [{ name: 'Name', type: 'title' }]);
  await seedRow(wsId, first.dataSourceId, { Name: 'First row' });
  await seedRow(wsId, second.dataSourceId, { Name: 'Second row' });
  await openAs(page, wsId);
  const panel = await selectDatabase(page, first.dataSourceId, '1');
  const gates: Array<() => void> = [];
  await page.route(`**/data-sources/${first.dataSourceId}/properties`, async (route) => {
    if (route.request().method() !== 'POST') return route.continue();
    await new Promise<void>((resolve) => gates.push(resolve));
    return route.continue();
  });
  const name = panel.getByTestId('add-existing-column-name');
  await name.fill('Delayed');
  await panel.getByTestId('add-existing-column-submit').click();
  await expect.poll(() => gates.length).toBe(1);

  await selectDatabase(page, second.dataSourceId, '1');
  await expect(name).toHaveValue('');
  await selectDatabase(page, first.dataSourceId, '1');
  await expect(name).toHaveValue('Delayed');
  await expect(name).toHaveAttribute('readonly', '');
  await expect(panel.getByTestId('add-existing-column-submit')).toBeDisabled();

  gates.shift()?.();
  await expect(
    tableOf(panel).locator('thead th').getByText('Delayed', { exact: true }),
  ).toBeVisible();
  await expect(name).toHaveValue('');
  await expect(panel.getByTestId('add-existing-column-submit')).toBeEnabled();
});

test('updates rollups when a reload is requested while a link save is still pending', async ({
  page,
}) => {
  const wsId = await seedWorkspace();
  const customers = await seedDatabase(wsId, 'Customers', [{ name: 'Name', type: 'title' }]);
  const invoices = await seedDatabase(wsId, 'Invoices', [
    { name: 'Name', type: 'title' },
    { name: 'Amount', type: 'number' },
  ]);
  const customer = await seedRow(wsId, customers.dataSourceId, { Name: 'Alice' });
  const invoice = await seedRow(wsId, invoices.dataSourceId, { Name: 'Inv 1', Amount: 10 });
  await seed(`/v1/workspaces/${wsId}/data-sources/${customers.dataSourceId}/properties`, {
    name: 'Invoices',
    type: 'relation',
    config: { dataSourceId: invoices.dataSourceId },
  });
  await seed(`/v1/workspaces/${wsId}/data-sources/${customers.dataSourceId}/properties`, {
    name: 'Total',
    type: 'rollup',
    config: { relation: 'Invoices', property: 'Amount', function: 'sum' },
  });
  const patch = await fetch(
    `${apiOrigin}/v1/workspaces/${wsId}/data-sources/${customers.dataSourceId}/rows/${customer.id}`,
    {
      method: 'PATCH',
      headers: { ...auth(), 'content-type': 'application/json' },
      body: JSON.stringify({ values: { Invoices: [invoice.id] } }),
    },
  );
  expect(patch.ok).toBe(true);
  await seedView(wsId, customers.dataSourceId, 'Other view');

  await openAs(page, wsId);
  const panel = await selectDatabase(page, customers.dataSourceId, '1');
  const relation = cellOf(panel, 'Alice', 'Invoices');
  await expect(relation).toContainText('Inv 1');
  await expect(cellOf(panel, 'Alice', 'Total')).toHaveText('10');

  const gates: Array<() => void> = [];
  await page.route(
    `**/data-sources/${customers.dataSourceId}/rows/${customer.id}`,
    async (route) => {
      if (route.request().method() !== 'PATCH') return route.continue();
      await new Promise<void>((resolve) => gates.push(resolve));
      return route.continue();
    },
  );
  await openRelationEditor(page, relation, 'Invoices');
  await relation.getByRole('button', { name: 'Remove link to Inv 1', exact: true }).click();
  await page.evaluate(() => {
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
  });
  await expect.poll(() => gates.length).toBe(1);

  const otherTab = viewTab(page, 'Other view');
  await otherTab.click();
  await expect(otherTab).toHaveAttribute('aria-selected', 'true');
  await page.waitForTimeout(300);
  gates.shift()?.();

  await expect(cellOf(panel, 'Alice', 'Invoices')).not.toContainText('Inv 1');
  await expect(cellOf(panel, 'Alice', 'Total')).toHaveText('0');
});

test('keeps an add-column draft for each database and restores it after switching back', async ({
  page,
}) => {
  const wsId = await seedWorkspace();
  const first = await seedDatabase(wsId, 'First', [{ name: 'Name', type: 'title' }]);
  const second = await seedDatabase(wsId, 'Second', [{ name: 'Name', type: 'title' }]);
  await seedRow(wsId, first.dataSourceId, { Name: 'First row' });
  await seedRow(wsId, second.dataSourceId, { Name: 'Second row' });
  await openAs(page, wsId);
  const panel = await selectDatabase(page, first.dataSourceId, '1');
  const name = panel.getByTestId('add-existing-column-name');
  const type = panel.getByTestId('add-existing-column-type');
  await name.fill('Formula draft');
  await type.selectOption('formula');
  await panel.getByTestId('add-existing-column-formula').fill('prop("Name")');

  await selectDatabase(page, second.dataSourceId, '1');
  await expect(name).toHaveValue('');
  await expect(type).toHaveValue('text');
  await expect(panel.getByTestId('add-existing-column-formula')).toHaveCount(0);
  await name.fill('Second draft');

  await selectDatabase(page, first.dataSourceId, '1');
  await expect(name).toHaveValue('Formula draft');
  await expect(type).toHaveValue('formula');
  await expect(panel.getByTestId('add-existing-column-formula')).toHaveValue('prop("Name")');

  await selectDatabase(page, second.dataSourceId, '1');
  await expect(name).toHaveValue('Second draft');
  await expect(type).toHaveValue('text');
});

test('drops a late linked row answer after the view or page changes', async ({ page }) => {
  const wsId = await seedWorkspace();
  const customers = await seedDatabase(wsId, 'Customers', [{ name: 'Name', type: 'title' }]);
  const alice = await seedRow(wsId, customers.dataSourceId, { Name: 'Alice' });
  const bob = await seedRow(wsId, customers.dataSourceId, { Name: 'Bob' });
  await seedRow(wsId, customers.dataSourceId, { Name: 'Carol' });
  await seed(`/v1/workspaces/${wsId}/data-sources/${customers.dataSourceId}/properties`, {
    name: 'Related',
    type: 'relation',
    config: { dataSourceId: customers.dataSourceId },
  });
  const patch = await fetch(
    `${apiOrigin}/v1/workspaces/${wsId}/data-sources/${customers.dataSourceId}/rows/${alice.id}`,
    {
      method: 'PATCH',
      headers: { ...auth(), 'content-type': 'application/json' },
      body: JSON.stringify({ values: { Related: [bob.id] } }),
    },
  );
  expect(patch.ok).toBe(true);
  await seedView(wsId, customers.dataSourceId, 'Other view');
  const elsewhere = await seed<{ id: string }>(`/v1/workspaces/${wsId}/pages`, {
    title: 'Elsewhere',
    parentId: null,
  });

  await openAs(page, wsId);
  const panel = await selectDatabase(page, customers.dataSourceId, '3');
  const relation = cellOf(panel, 'Alice', 'Related');
  const bobLabel = relation.getByRole('button', { name: 'Bob', exact: true });
  await expect(bobLabel).toBeVisible();

  const gates: Array<() => void> = [];
  await page.route(`**/data-sources/${customers.dataSourceId}/rows/${bob.id}`, async (route) => {
    if (route.request().method() !== 'GET') return route.continue();
    await new Promise<void>((resolve) => gates.push(resolve));
    return route.continue();
  });
  const lateRowResponse = () =>
    page.waitForResponse(
      (response) =>
        response.request().method() === 'GET' &&
        new URL(response.url()).pathname.endsWith(`/rows/${bob.id}`),
    );

  await bobLabel.click();
  await expect.poll(() => gates.length).toBe(1);
  const otherTab = viewTab(page, 'Other view');
  await otherTab.click();
  await expect(otherTab).toHaveAttribute('aria-selected', 'true');
  const firstResponse = lateRowResponse();
  gates.shift()?.();
  await firstResponse;
  await page.waitForTimeout(300);
  await expect(panel).toBeVisible();
  await expect(page.getByTestId('page-title')).toHaveCount(0);
  await expect(otherTab).toHaveAttribute('aria-selected', 'true');

  await bobLabel.click();
  await expect.poll(() => gates.length).toBe(1);
  await page.locator(`#treeitem-${elsewhere.id}`).click();
  await expect(page.getByTestId('breadcrumb-current')).toHaveText('Elsewhere');
  const secondResponse = lateRowResponse();
  gates.shift()?.();
  await secondResponse;
  await page.waitForTimeout(300);
  await expect(page.getByTestId('breadcrumb-current')).toHaveText('Elsewhere');
  await expect(page.getByTestId('page-title')).toHaveValue('Elsewhere');

  await openDatabases(page);
  const panelAgain = await selectDatabase(page, customers.dataSourceId, '3');
  const relationAgain = cellOf(panelAgain, 'Alice', 'Related');
  const bobAgain = relationAgain.getByRole('button', { name: 'Bob', exact: true });
  await bobAgain.click();
  await expect.poll(() => gates.length).toBe(1);
  await panelAgain.getByLabel('Filter property').selectOption('Name');
  await panelAgain.getByLabel('Filter value').fill('Alice');
  await panelAgain.getByRole('button', { name: 'Apply filter and sort', exact: true }).click();
  const thirdResponse = lateRowResponse();
  gates.shift()?.();
  await thirdResponse;
  await page.waitForTimeout(300);
  await expect(panelAgain).toBeVisible();
  await expect(page.getByTestId('breadcrumb-current')).toHaveCount(0);

  await bobAgain.click();
  await expect.poll(() => gates.length).toBe(1);
  await cellOf(panelAgain, 'Alice', 'Name').hover();
  await tableOf(panelAgain)
    .locator('tbody tr', { hasText: 'Alice' })
    .locator('.nn-open-row')
    .click();
  const side = page.getByRole('complementary', { name: 'Open row', exact: true });
  await expect(side).toBeVisible();
  const fourthResponse = lateRowResponse();
  gates.shift()?.();
  await fourthResponse;
  await page.waitForTimeout(300);
  await expect(side).toBeVisible();
  await expect(side.getByTestId('page-title')).toHaveValue('Alice');
  await expect(page.getByTestId('breadcrumb-current')).toHaveCount(0);
});
