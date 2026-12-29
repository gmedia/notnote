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

async function seedWorkspace(): Promise<string> {
  const slug = `ws-order-${randomBytes(4).toString('hex')}`;
  const { id } = await seedPost<{ id: string }>('/v1/workspaces', { name: slug, slug });
  workspacesToClean.push(id);
  return id;
}

async function seedDatabase(wsId: string, title: string, rowCount: number): Promise<string> {
  const { dataSourceId } = await seedPost<{ dataSourceId: string }>(
    `/v1/workspaces/${wsId}/databases`,
    {
      title,
      properties: [
        { name: 'Name', type: 'title' },
        { name: 'Notes', type: 'text' },
        { name: 'Score', type: 'number' },
      ],
    },
  );
  for (let start = 0; start < rowCount; start += 50) {
    const items = Array.from({ length: Math.min(50, rowCount - start) }, (_, i) => ({
      values: { Name: `${title} ${start + i}`, Notes: 'note', Score: start + i },
    }));
    await seedPost(`/v1/workspaces/${wsId}/data-sources/${dataSourceId}/bulk-rows`, { items });
  }
  return dataSourceId;
}

async function openWorkspace(page: Page, wsId: string): Promise<void> {
  const switcher = page.locator('#workspace-switcher');
  await expect(switcher.locator(`option[value="${wsId}"]`)).toHaveCount(1);
  await switcher.selectOption(wsId);
}

function columnUi(page: Page) {
  const panel = page.locator('section[aria-label="Databases"]');
  const table = panel.locator('table[aria-label="Database rows"]');
  const moveButtons = table.locator('thead button');
  const ui = {
    panel,
    moveButtons,
    select: panel.locator('#database-select'),
    count: panel.getByTestId('db-rows-count'),
    alert: panel.getByTestId('move-column-error'),
    move: (name: string, direction: 'left' | 'right') =>
      table.getByRole('button', { name: `Move column ${name} ${direction}`, exact: true }),
    expectOrder: async (names: readonly string[]) => {
      await expect(table.locator('thead th > span')).toHaveText([...names]);
      const cells = table.locator('tbody tr').first().locator('td');
      await expect(cells).toHaveCount(names.length + 1);
      const columns = await cells.evaluateAll((all) => all.map((td) => td.dataset['column']));
      expect(columns).toEqual([...names, 'actions']);
      const inputs = panel.getByRole('form', { name: 'Add row', exact: true }).locator('input');
      const labels = await inputs.evaluateAll((all) => all.map((el) => el.ariaLabel));
      expect(labels).toEqual(names.map((name) => `Row ${name}`));
    },
    expectSettled: async (names: readonly string[]) => {
      for (const [i, name] of names.entries()) {
        await expect(ui.move(name, 'left')).toBeEnabled({ enabled: i > 0 });
        await expect(ui.move(name, 'right')).toBeEnabled({ enabled: i < names.length - 1 });
      }
    },
  };
  return ui;
}

async function openTasks(page: Page, rowCount = 2) {
  const wsId = await seedWorkspace();
  const dsId = await seedDatabase(wsId, 'Tasks', rowCount);
  await page.goto('/');
  await page.getByLabel('Stub user subject').fill('alice');
  await page.getByRole('button', { name: 'Switch user', exact: true }).click();
  await openWorkspace(page, wsId);
  const ui = columnUi(page);
  await expect(ui.select.locator(`option[value="${dsId}"]`)).toHaveCount(1);
  await ui.select.selectOption(dsId);
  await expect(ui.count).toHaveText(String(Math.min(rowCount, 200)));
  await ui.expectOrder(['Name', 'Notes', 'Score']);
  return { ...ui, wsId, dsId, orderPath: `**/data-sources/${dsId}/properties-order` };
}

async function holdRequests(page: Page, path: string) {
  const gates: Array<() => void> = [];
  await page.route(path, async (route) => {
    await new Promise<void>((resolve) => gates.push(resolve));
    await route.continue();
  });
  return gates;
}

test('moves a column to the right, keeps the state of the table, and survives a reload', async ({
  page,
}) => {
  const ui = await openTasks(page, 205);
  const { panel, count } = ui;
  await panel.getByLabel('Filter property').selectOption('Notes');
  await panel.getByLabel('Filter value').fill('note');
  await panel.getByLabel('Sort property').selectOption('Name');
  await panel.getByLabel('Sort order').selectOption('desc');
  const counted = page.waitForRequest(
    (request) =>
      request.url().endsWith('/rows/count') && (request.postData() ?? '').includes('"note"'),
  );
  await panel.getByRole('button', { name: 'Apply filter and sort', exact: true }).click();
  await expect(count).toHaveText('200');
  await counted;
  await panel.getByRole('button', { name: 'Load more rows', exact: true }).click();
  await expect(count).toHaveText('205');
  await panel.getByTestId('edit-row-button').first().click();
  await panel.getByLabel('Edit Notes').fill('edited draft');
  await panel.getByLabel('Row Name').fill('Unsaved row');
  await panel.getByLabel('Row Score').fill('7');
  const titles = panel.locator('td[data-column="Name"]');
  const titlesBefore = await titles.allTextContents();

  const sent: string[] = [];
  page.on('request', (request) => {
    const { pathname } = new URL(request.url());
    if (pathname.startsWith('/v1/')) sent.push(`${request.method()} ${pathname.split('/').pop()}`);
  });
  await ui.move('Name', 'right').focus();
  await page.keyboard.press('Enter');
  await ui.expectSettled(['Notes', 'Name', 'Score']);
  await ui.expectOrder(['Notes', 'Name', 'Score']);
  await expect(ui.move('Name', 'right')).toBeFocused();
  await expect(ui.alert).toHaveCount(0);
  await expect.poll(() => sent).toEqual(['PUT properties-order', 'POST count']);

  await expect(count).toHaveText('205');
  expect(await titles.allTextContents()).toEqual(titlesBefore);
  await expect(panel.getByLabel('Filter property')).toHaveValue('Notes');
  await expect(panel.getByLabel('Filter value')).toHaveValue('note');
  await expect(panel.getByLabel('Sort property')).toHaveValue('Name');
  await expect(panel.getByLabel('Sort order')).toHaveValue('desc');
  await expect(panel.getByLabel('Edit Notes')).toHaveValue('edited draft');
  await expect(panel.getByLabel('Row Name')).toHaveValue('Unsaved row');
  await expect(panel.getByLabel('Row Score')).toHaveValue('7');

  await page.reload();
  await openWorkspace(page, ui.wsId);
  await expect(count).toHaveText('200');
  await ui.expectOrder(['Notes', 'Name', 'Score']);
});

test('stops at both edges, blocks a second move, and keeps the focus on the column', async ({
  page,
}) => {
  const ui = await openTasks(page);
  await ui.expectSettled(['Name', 'Notes', 'Score']);
  const gates = await holdRequests(page, ui.orderPath);

  await ui.move('Notes', 'right').focus();
  await page.keyboard.press('Space');
  await expect.poll(() => gates.length).toBe(1);
  await expect(ui.moveButtons).toHaveCount(6);
  for (const button of await ui.moveButtons.all()) await expect(button).toBeDisabled();
  await ui.expectOrder(['Name', 'Notes', 'Score']);
  gates.pop()?.();
  await ui.expectSettled(['Name', 'Score', 'Notes']);
  await ui.expectOrder(['Name', 'Score', 'Notes']);
  await expect(ui.move('Notes', 'left')).toBeFocused();

  await page.keyboard.press('Enter');
  await expect.poll(() => gates.length).toBe(1);
  gates.pop()?.();
  await ui.expectSettled(['Name', 'Notes', 'Score']);
  await expect(ui.move('Notes', 'left')).toBeFocused();
  await page.keyboard.press('Enter');
  await expect.poll(() => gates.length).toBe(1);
  await ui.panel.getByLabel('Row Score').focus();
  gates.pop()?.();
  await ui.expectSettled(['Notes', 'Name', 'Score']);
  await ui.expectOrder(['Notes', 'Name', 'Score']);
  await expect(ui.panel.getByLabel('Row Score')).toBeFocused();
});

test('a failed move shows an alert and keeps the old order', async ({ page }) => {
  const ui = await openTasks(page);
  await page.route(ui.orderPath, (route) =>
    route.fulfill({
      status: 500,
      json: { error: { code: 'internal_error', message: 'Order failed' } },
    }),
  );
  await ui.move('Score', 'left').focus();
  await page.keyboard.press('Enter');
  await expect(ui.alert).toHaveAttribute('role', 'alert');
  await expect(ui.alert).toHaveText('Column not moved: Order failed');
  await ui.expectSettled(['Name', 'Notes', 'Score']);
  await ui.expectOrder(['Name', 'Notes', 'Score']);
  await expect(ui.move('Score', 'left')).toBeFocused();

  await page.unroute(ui.orderPath);
  await page.keyboard.press('Enter');
  await ui.expectSettled(['Name', 'Score', 'Notes']);
  await ui.expectOrder(['Name', 'Score', 'Notes']);
  await expect(ui.alert).toHaveCount(0);
});

test('loads the columns again when another user added one, and the next try works', async ({
  page,
}) => {
  const ui = await openTasks(page);
  await ui.panel.getByTestId('edit-row-button').first().click();
  await ui.panel.getByLabel('Edit Notes').fill('edited');
  await ui.panel.getByLabel('Row Notes').fill('unsaved');
  const dsPath = `/v1/workspaces/${ui.wsId}/data-sources/${ui.dsId}`;
  for (const [name, type] of [
    ['Done', 'checkbox'],
    ['Extra', 'text'],
  ]) {
    await seedPost(`${dsPath}/properties`, { name, type });
  }
  const rowId = await ui.panel.locator('tr[data-row-id]').first().getAttribute('data-row-id');
  const checked = await fetch(`${apiOrigin}${dsPath}/rows/${rowId}`, {
    method: 'PATCH',
    headers: { authorization: 'Bearer stub:alice', 'content-type': 'application/json' },
    body: JSON.stringify({ values: { Done: true } }),
  });
  expect(checked.status).toBe(200);

  await ui.move('Name', 'right').click();
  await expect(ui.alert).toContainText('The columns were loaded again');
  await ui.expectOrder(['Name', 'Notes', 'Score', 'Done', 'Extra']);
  await expect(ui.move('Name', 'right')).toBeFocused();
  await expect(ui.panel.getByLabel('Row Notes')).toHaveValue('unsaved');

  await ui.move('Name', 'right').click();
  await ui.expectSettled(['Notes', 'Name', 'Score', 'Done', 'Extra']);
  await ui.expectOrder(['Notes', 'Name', 'Score', 'Done', 'Extra']);
  await expect(ui.alert).toHaveCount(0);
  await expect(ui.panel.getByLabel('Row Notes')).toHaveValue('unsaved');
  await expect(ui.panel.getByLabel('Edit Notes')).toHaveValue('edited');
  await ui.panel.getByLabel('Edit Extra').fill('added later');

  const patch = page.waitForRequest((request) => request.method() === 'PATCH');
  await ui.panel.getByTestId('save-row-edit-button').click();
  const { values } = (await patch).postDataJSON() as { values: Record<string, unknown> };
  expect(values).toEqual({
    Name: expect.any(String),
    Notes: 'edited',
    Score: expect.any(Number),
    Extra: 'added later',
  });
  await expect(ui.panel.getByTestId('edit-row-form')).toHaveCount(0);
  const saved = ui.panel.locator(`tr[data-row-id="${rowId}"]`);
  await expect(saved.locator('td[data-column="Notes"]')).toHaveText('edited');
  await expect(saved.locator('td[data-column="Extra"]')).toHaveText('added later');
  await expect(saved.locator('td[data-column="Done"]')).toHaveText('true');
});

test('a late response does not touch another database, workspace or user', async ({ page }) => {
  const ui = await openTasks(page);
  const otherDs = await seedDatabase(ui.wsId, 'Other', 1);
  const otherWs = await seedWorkspace();
  await seedDatabase(otherWs, 'Elsewhere', 1);
  await page.reload();
  await openWorkspace(page, ui.wsId);
  await expect(ui.count).toHaveText('2');

  const gates: Array<(fail: boolean) => void> = [];
  await page.route(ui.orderPath, async (route) => {
    const fail = await new Promise<boolean>((resolve) => gates.push(resolve));
    if (!fail) return route.continue();
    return route.fulfill({
      status: 500,
      json: { error: { code: 'internal_error', message: 'Late failure' } },
    });
  });
  const startMove = async (name: string): Promise<void> => {
    await ui.move(name, 'right').click();
    await expect.poll(() => gates.length).toBe(1);
  };
  const finishMove = async (fail: boolean): Promise<void> => {
    const response = page.waitForResponse((r) => r.url().endsWith('/properties-order'));
    gates.pop()?.(fail);
    await (await response).finished();
    await page.waitForTimeout(300);
  };

  for (const fail of [true, false]) {
    await startMove('Name');
    await ui.select.selectOption(otherDs);
    await expect(ui.count).toHaveText('1');
    await ui.expectSettled(['Name', 'Notes', 'Score']);
    await finishMove(fail);
    await expect(ui.alert).toHaveCount(0);
    await ui.expectOrder(['Name', 'Notes', 'Score']);
    await ui.select.selectOption(ui.dsId);
    await expect(ui.count).toHaveText('2');
    await expect(ui.alert).toHaveCount(0);
    await ui.expectOrder(['Name', 'Notes', 'Score']);
  }

  await seedPost(`/v1/workspaces/${ui.wsId}/data-sources/${ui.dsId}/properties`, {
    name: 'Done',
    type: 'checkbox',
  });
  await startMove('Name');
  await ui.select.selectOption(otherDs);
  await expect(ui.count).toHaveText('1');
  const reloaded = page.waitForResponse((r) => r.url().endsWith('/databases'));
  await finishMove(false);
  expect((await reloaded).status()).toBe(200);
  await expect(ui.alert).toHaveCount(0);
  await ui.select.selectOption(ui.dsId);
  await expect(ui.count).toHaveText('2');
  await expect(ui.alert).toHaveCount(0);
  await ui.expectOrder(['Name', 'Notes', 'Score']);

  await startMove('Name');
  await openWorkspace(page, otherWs);
  await expect(ui.select.locator('option')).toHaveText(['Select a database', 'Elsewhere']);
  await ui.select.selectOption({ label: 'Elsewhere' });
  await expect(ui.count).toHaveText('1');
  await finishMove(true);
  await expect(ui.alert).toHaveCount(0);
  await ui.expectOrder(['Name', 'Notes', 'Score']);

  await openWorkspace(page, ui.wsId);
  await ui.select.selectOption(ui.dsId);
  await expect(ui.count).toHaveText('2');
  await startMove('Notes');
  await page.getByLabel('Stub user subject').fill('bob');
  await page.getByRole('button', { name: 'Switch user', exact: true }).click();
  await expect(page.locator(`#workspace-switcher option[value="${ui.wsId}"]`)).toHaveCount(0);
  await finishMove(false);
  await expect(ui.alert).toHaveCount(0);
  await expect(ui.moveButtons).toHaveCount(0);
});
