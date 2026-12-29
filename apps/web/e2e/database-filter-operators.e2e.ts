import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { randomBytes } from 'node:crypto';
import { Pool } from 'pg';
import { apiOrigin, pgAdminUrl } from './stack-config.ts';

const workspacesToClean: string[] = [];

test.afterEach(async () => {
  const ids = workspacesToClean.splice(0);
  if (ids.length === 0) return;
  const pool = new Pool({ connectionString: pgAdminUrl, max: 1 });
  try {
    await pool.query('DELETE FROM workspaces WHERE id = ANY($1::uuid[])', [ids]);
  } finally {
    await pool.end();
  }
});

async function seedPost<T>(path: string, body: unknown): Promise<T> {
  const res = await fetch(`${apiOrigin}${path}`, {
    method: 'POST',
    headers: { authorization: 'Bearer stub:alice', 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  expect(res.status, `${path} -> ${res.status}: ${text}`).toBe(201);
  return JSON.parse(text) as T;
}

async function openSeededTable(page: Page) {
  const slug = `ws-ops-${randomBytes(4).toString('hex')}`;
  const { id: wsId } = await seedPost<{ id: string }>('/v1/workspaces', { name: slug, slug });
  workspacesToClean.push(wsId);
  const { dataSourceId } = await seedPost<{ dataSourceId: string }>(
    `/v1/workspaces/${wsId}/databases`,
    {
      title: 'Operators',
      properties: [
        { name: 'Name', type: 'title' },
        { name: 'Notes', type: 'text' },
        { name: 'Score', type: 'number' },
        { name: 'Done', type: 'checkbox' },
        { name: 'Due', type: 'date' },
        { name: 'Tags', type: 'multi_select' },
      ],
    },
  );
  const rowsPath = `/v1/workspaces/${wsId}/data-sources/${dataSourceId}/rows`;
  for (const values of [
    { Name: 'Low', Notes: 'red fox', Score: 1, Done: true, Due: '2026-01-10', Tags: ['a'] },
    { Name: 'Mid', Notes: 'blue bird', Score: 5, Done: false, Due: '2026-02-10' },
    { Name: 'Top', Notes: 'red bird', Score: 9, Done: false, Tags: ['a', 'b'] },
  ]) {
    await seedPost(rowsPath, { values });
  }

  const requests: string[] = [];
  page.on('request', (request) => {
    const url = new URL(request.url());
    if (request.method() === 'GET' && url.pathname === rowsPath) requests.push(url.search);
  });
  const panel = page.locator('section[aria-label="Databases"]');
  const titles = panel.locator('table[aria-label="Database rows"] td[data-column="Name"]');
  const database = panel.locator('#database-select');
  const switcher = page.locator('#workspace-switcher');
  const ui = {
    panel,
    requests,
    database,
    prop: panel.getByLabel('Filter property', { exact: true }),
    op: panel.getByLabel('Filter operator', { exact: true }),
    value: panel.getByLabel('Filter value', { exact: true }),
    apply: panel.getByRole('button', { name: 'Apply filter and sort', exact: true }),
    alert: panel.getByTestId('db-error'),
    selectWorkspace: async () => {
      await expect(switcher.locator(`option[value="${wsId}"]`)).toHaveCount(1);
      await switcher.selectOption(wsId);
    },
    expectNames: async (...names: readonly string[]) => {
      await expect
        .poll(async () => [...(await titles.allTextContents())].sort())
        .toEqual([...names].sort());
    },
    applyAndExpect: async (query: string, ...names: readonly string[]) => {
      const before = requests.length;
      const response = page.waitForResponse((res) => new URL(res.url()).pathname === rowsPath);
      await ui.apply.click();
      await (await response).finished();
      await expect(ui.alert).toHaveCount(0);
      await ui.expectNames(...names);
      expect(requests.slice(before)).toEqual([query]);
    },
    applyAndExpectAlert: async (message: string) => {
      const before = requests.length;
      const shown = await titles.allTextContents();
      await ui.apply.click();
      await expect(ui.alert).toHaveAttribute('role', 'alert');
      await expect(ui.alert).toHaveText(message);
      await page.waitForTimeout(300);
      expect(requests.length).toBe(before);
      expect(await titles.allTextContents()).toEqual(shown);
    },
  };
  await page.goto('/');
  await page.getByLabel('Stub user subject').fill('alice');
  await page.getByRole('button', { name: 'Switch user', exact: true }).click();
  await ui.selectWorkspace();
  await expect(database.locator(`option[value="${dataSourceId}"]`)).toHaveCount(1);
  await database.selectOption(dataSourceId);
  await ui.expectNames('Low', 'Mid', 'Top');
  return { ...ui, dataSourceId };
}

test('filters with gte, not_contains, is_empty and neq', async ({ page }) => {
  const { prop, op, value, applyAndExpect } = await openSeededTable(page);

  await prop.selectOption('Score');
  await expect(value).toHaveAttribute('type', 'number');
  await op.selectOption({ label: 'greater than or equal to' });
  await expect(op).toHaveValue('gte');
  await value.fill('5');
  await applyAndExpect('?filterProp=Score&op=gte&value=5', 'Mid', 'Top');

  await prop.selectOption('Due');
  await expect(op).toHaveValue('gte');
  await expect(value).toHaveAttribute('type', 'date');
  await expect(value).toHaveValue('');
  await value.fill('2026-02-01');
  await applyAndExpect('?filterProp=Due&op=gte&value=2026-02-01', 'Mid');

  await prop.selectOption('Notes');
  await expect(op).toHaveValue('eq');
  await expect(value).toHaveAttribute('type', 'text');
  await op.selectOption('not_contains');
  await value.fill('red');
  await applyAndExpect('?filterProp=Notes&op=not_contains&value=red', 'Mid');

  await prop.selectOption('Tags');
  await expect(op.locator('option')).toHaveText(['is empty', 'is not empty']);
  await expect(op).toHaveValue('is_empty');
  await expect(value).toBeDisabled();
  await expect(value).toHaveValue('red');
  await applyAndExpect('?filterProp=Tags&op=is_empty&value=', 'Mid');

  await prop.selectOption('Notes');
  await expect(op).toHaveValue('is_empty');
  await expect(value).toBeDisabled();
  await op.selectOption('contains');
  await expect(value).toBeEnabled();
  await expect(value).toHaveValue('red');
  await applyAndExpect('?filterProp=Notes&op=contains&value=red', 'Low', 'Top');

  await prop.selectOption('Done');
  await op.selectOption('neq');
  await expect(value.locator('option')).toHaveText(['Select a value', 'true', 'false']);
  await value.selectOption('true');
  await applyAndExpect('?filterProp=Done&op=neq&value=true', 'Mid', 'Top');
});

test('an operator without its value shows an alert and sends no request', async ({ page }) => {
  const ui = await openSeededTable(page);
  const { panel, prop, op, value, alert, requests, applyAndExpect, applyAndExpectAlert } = ui;
  await prop.selectOption('Notes');
  await op.selectOption('starts_with');
  await applyAndExpectAlert('The filter "Notes starts with" needs a value');
  await value.fill('red');
  await applyAndExpect('?filterProp=Notes&op=starts_with&value=red', 'Low', 'Top');

  await prop.selectOption('Score');
  await expect(value).toHaveValue('');
  await applyAndExpectAlert('The filter "Score equals" needs a value');
  await prop.selectOption('Due');
  await applyAndExpectAlert('The filter "Due equals" needs a value');
  await prop.selectOption('Done');
  await applyAndExpectAlert('The filter "Done equals" needs a value');

  await panel.getByLabel('Saved view name', { exact: true }).fill('Incomplete');
  await panel.getByRole('button', { name: 'Save view', exact: true }).click();
  await expect(panel.getByTestId('saved-view-error')).toHaveText(
    'The filter "Done equals" needs a value',
  );

  await panel.getByLabel('Row Name').fill('New');
  await panel.getByLabel('Row Notes').fill('red panda');
  await panel.getByRole('button', { name: 'Add row', exact: true }).click();
  await ui.expectNames('Low', 'Top', 'New');
  await expect(alert).toHaveText('The filter "Done equals" needs a value');
  expect(requests.at(-1)).toBe('?filterProp=Notes&op=starts_with&value=red');
});

test('a saved view with is_not_empty is applied after a reload', async ({ page }) => {
  const ui = await openSeededTable(page);
  const { panel, requests, database, prop, op, value } = ui;
  const view = panel.getByLabel('Saved view', { exact: true });
  await prop.selectOption('Tags');
  await op.selectOption('is_not_empty');
  const saved = page.waitForRequest(
    (request) => request.method() === 'POST' && request.url().endsWith('/views'),
  );
  await panel.getByLabel('Saved view name', { exact: true }).fill('Tagged');
  await panel.getByRole('button', { name: 'Save view', exact: true }).click();
  expect((await saved).postDataJSON()).toEqual({
    name: 'Tagged',
    config: { filters: [{ prop: 'Tags', op: 'is_not_empty' }], sorts: [] },
  });
  await expect(view.locator('option:checked')).toHaveText('Tagged');

  await page.reload();
  await ui.selectWorkspace();
  await expect(database).toHaveValue(ui.dataSourceId);
  await ui.expectNames('Low', 'Mid', 'Top');
  await view.selectOption({ label: 'Tagged' });
  await panel.getByRole('button', { name: 'Apply view', exact: true }).click();
  await ui.expectNames('Low', 'Top');
  await expect(prop).toHaveValue('Tags');
  await expect(op).toHaveValue('is_not_empty');
  await expect(value).toBeDisabled();
  await expect(panel.getByTestId('saved-view-error')).toHaveCount(0);
  await expect(ui.alert).toHaveCount(0);
  expect(requests.at(-1)).toBe('?filterProp=Tags&op=is_not_empty&value=');
});
