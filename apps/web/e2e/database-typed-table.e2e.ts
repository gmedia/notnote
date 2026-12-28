import { expect, test } from '@playwright/test';
import type { Locator, Page, Response } from '@playwright/test';
import { randomBytes } from 'node:crypto';
import { Pool } from 'pg';
import { pgAdminUrl } from './stack-config.ts';

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => (resolve = r));
  return { promise, resolve };
}

async function afterNextPaint(page: Page): Promise<void> {
  await page.evaluate(
    () =>
      new Promise<void>((resolve) => {
        requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
      }),
  );
}

async function switchToSubject(page: Page, subject: string): Promise<void> {
  await page.goto('/');
  await expect(page.getByRole('heading', { name: 'NotNote', exact: true })).toBeVisible();
  await page.getByLabel('Stub user subject').fill(subject);
  await page.getByRole('button', { name: 'Switch user', exact: true }).click();
  await expect(page.locator('[data-state="workspaces-loading"]')).toHaveCount(0);
  await expect(
    page.locator('[data-state="workspaces-empty"], #workspace-switcher').first(),
  ).toBeVisible();
}

async function createWorkspace(page: Page, name: string, slug: string): Promise<string> {
  const switcher = page.locator('#workspace-switcher');
  await expect(page.getByLabel('New workspace name')).toBeVisible();
  const prev = (await switcher.count()) === 1 ? await switcher.inputValue() : '';
  await page.getByLabel('New workspace name').fill(name);
  await page.getByLabel('New workspace slug').fill(slug);
  await page.getByRole('button', { name: 'Create workspace', exact: true }).click();
  await expect(switcher).toBeVisible();
  await expect(switcher).not.toHaveValue(prev);
  await expect(page.locator('[data-state="pages-empty"], [role="tree"]').first()).toBeVisible();
  await expect(page.locator('[data-state="mutation-error"]')).toHaveCount(0);
  return switcher.inputValue();
}

async function selectWorkspace(page: Page, workspaceId: string): Promise<void> {
  const switcher = page.locator('#workspace-switcher');
  await expect(switcher).toBeVisible();
  await switcher.selectOption(workspaceId);
  await expect(switcher).toHaveValue(workspaceId);
  await expect(page.locator('[data-state="pages-loading"]')).toHaveCount(0);
  await expect(page.locator('[data-state="pages-empty"], [role="tree"]').first()).toBeVisible();
}

async function addTypedRow(
  p: Locator,
  name: string,
  priority: string,
  points: string,
  due: string,
): Promise<void> {
  await p.getByLabel('Row Name').fill(name);
  await p.getByLabel('Row Priority').fill(priority);
  await p.getByLabel('Row Points').fill(points);
  await p.getByLabel('Row DueDate').fill(due);
  await p.getByRole('button', { name: 'Add row', exact: true }).click();
}

test('typed database table uses listDatabases schema and exact filter/sort matrix', async ({
  page,
}) => {
  const runId = randomBytes(4).toString('hex');
  const pool = new Pool({ connectionString: pgAdminUrl, max: 1 });
  const workspaceIds: string[] = [];
  try {
    await switchToSubject(page, 'alice');
    const wsAId = await createWorkspace(page, `ws-typed-a-${runId}`, `ws-typed-a-${runId}`);
    workspaceIds.push(wsAId);
    await selectWorkspace(page, wsAId);

    const p = page.locator('section[aria-label="Databases"]');
    const table = p.locator('table[aria-label="Database rows"]');
    const dbSelect = p.locator('#database-select');
    const count = p.getByTestId('db-rows-count');
    const bodyRows = table.locator('tbody tr');
    const filterProp = p.getByLabel('Filter property');
    const filterOp = p.getByLabel('Filter operator');
    const filterVal = p.getByLabel('Filter value');
    const applyBtn = p.getByRole('button', { name: 'Apply filter and sort', exact: true });
    const colName = p.getByTestId('new-column-name');
    const colType = p.getByTestId('new-column-type');
    const headers = ['Name', 'Priority', 'Points', 'DueDate'];

    await p.getByLabel('New database title').fill(`Tasks ${runId}`);
    await expect(colType.locator('option')).toHaveCount(11);
    for (const [name, type] of [
      ['Priority', 'select'],
      ['Points', 'number'],
      ['DueDate', 'date'],
    ] as const) {
      await colName.fill(name);
      await colType.selectOption(type);
      await p.getByTestId('add-column-button').click();
    }
    await expect(p.getByTestId('pending-column')).toHaveText([
      'Priority (select)',
      'Points (number)',
      'DueDate (date)',
    ]);
    await colName.fill('Priority');
    await p.getByTestId('add-column-button').click();
    await expect(p.getByTestId('db-error')).toBeVisible();
    await expect(p.getByTestId('pending-column')).toHaveCount(3);
    await colName.fill('');

    await p.getByRole('button', { name: 'Create database', exact: true }).click();
    await expect(dbSelect).not.toHaveValue('');
    await expect(p.getByTestId('pending-column')).toHaveCount(0);
    await expect(p.getByTestId('db-error')).toHaveCount(0);
    const dsId = await dbSelect.inputValue();
    await expect(table.locator('th')).toHaveText(headers);

    await addTypedRow(p, 'RowAlpha', '', '3', '2026-04-10');
    await expect(count).toHaveText('1');
    await addTypedRow(p, 'RowBeta', 'High', '10', '2026-04-20');
    await expect(count).toHaveText('2');
    await expect(table).toContainText('RowAlpha');
    await expect(table).toContainText('RowBeta');

    await filterProp.selectOption('Points');
    await filterOp.selectOption('gte');
    await filterVal.fill('5');
    await applyBtn.click();
    await expect(count).toHaveText('1');
    await expect(table).toContainText('RowBeta');
    await expect(table).not.toContainText('RowAlpha');

    await filterProp.selectOption('Priority');
    await expect(filterOp).toHaveValue('eq');
    await filterOp.selectOption('is_empty');
    await expect(filterVal).toBeDisabled();
    await applyBtn.click();
    await expect(count).toHaveText('1');
    await expect(table).toContainText('RowAlpha');

    await filterProp.selectOption('');
    await p.getByLabel('Sort property').selectOption('Points');
    await p.getByLabel('Sort order').selectOption('desc');
    await applyBtn.click();
    await expect(count).toHaveText('2');
    await expect(bodyRows.nth(0)).toContainText('RowBeta');
    await expect(bodyRows.nth(1)).toContainText('RowAlpha');
    await expect(bodyRows.nth(0).locator('td[data-column="Points"]')).toHaveText('10');
    await expect(bodyRows.nth(1).locator('td[data-column="Points"]')).toHaveText('3');

    await filterProp.selectOption('DueDate');
    await filterOp.selectOption('gte');
    await filterVal.fill('2026-04-15');
    await applyBtn.click();
    await expect(count).toHaveText('1');
    await expect(table).toContainText('RowBeta');
    await expect(table).not.toContainText('RowAlpha');

    await filterProp.selectOption('');
    await p.getByLabel('Sort property').selectOption('');
    await applyBtn.click();
    await expect(count).toHaveText('2');

    await page.reload();
    await expect(page.getByRole('heading', { name: 'NotNote', exact: true })).toBeVisible();
    await selectWorkspace(page, wsAId);
    await expect(dbSelect.locator(`option[value="${dsId}"]`)).toHaveCount(1);
    await dbSelect.selectOption(dsId);
    await expect(dbSelect).toHaveValue(dsId);
    await expect(count).toHaveText('2');
    await expect(table.locator('th')).toHaveText(headers);
    const alphaCells = table.locator('tbody tr', { hasText: 'RowAlpha' });
    await expect(alphaCells.locator('td[data-column="Points"]')).toHaveText('3');
    await expect(alphaCells.locator('td[data-column="DueDate"]')).toHaveText('2026-04-10');
    const betaCells = table.locator('tbody tr', { hasText: 'RowBeta' });
    await expect(betaCells.locator('td[data-column="Priority"]')).toHaveText('High');
    await expect(betaCells.locator('td[data-column="Points"]')).toHaveText('10');

    await p.getByLabel('Row Name').fill(`DraftSecret-${runId}`);
    const wsBId = await createWorkspace(page, `ws-typed-b-${runId}`, `ws-typed-b-${runId}`);
    workspaceIds.push(wsBId);
    await selectWorkspace(page, wsBId);
    await expect(dbSelect).toHaveValue('');
    await expect(dbSelect.locator(`option[value="${dsId}"]`)).toHaveCount(0);
    for (const col of headers.slice(1)) await expect(p).not.toContainText(col);
    await expect(page.getByLabel('Row Name')).toHaveCount(0);
    await expect(page.locator('body')).not.toContainText(`DraftSecret-${runId}`);

    await page.getByLabel('Stub user subject').fill('bob');
    await page.getByRole('button', { name: 'Switch user', exact: true }).click();
    await expect(page.locator('[data-state="workspaces-loading"]')).toHaveCount(0);
    await expect(page.locator('body')).not.toContainText(`DraftSecret-${runId}`);
    await expect(page.locator('body')).not.toContainText('RowAlpha');
  } finally {
    try {
      for (const id of workspaceIds) await pool.query('DELETE FROM workspaces WHERE id = $1', [id]);
    } finally {
      await pool.end();
    }
  }
});

test('create rejects merged duplicates and retries failed post-create list refresh without duplicating', async ({
  page,
}) => {
  const runId = randomBytes(4).toString('hex');
  const pool = new Pool({ connectionString: pgAdminUrl, max: 1 });
  const workspaceIds: string[] = [];
  try {
    await switchToSubject(page, 'alice');
    const wsId = await createWorkspace(page, `ws-cr-${runId}`, `ws-cr-${runId}`);
    workspaceIds.push(wsId);
    await selectWorkspace(page, wsId);

    const p = page.locator('section[aria-label="Databases"]');
    const createBtn = p.getByRole('button', { name: 'Create database', exact: true });
    const retryBtn = p.getByRole('button', { name: 'Retry', exact: true });
    const createError = p.getByTestId('create-error');
    const dbSelect = p.locator('#database-select');
    const routePattern = `**/v1/workspaces/${wsId}/databases`;
    let postCount = 0;
    let failedLists = 0;
    let listsToFail = 0;
    let holdList = false;
    const listGate = deferred();
    const listSeen = deferred();
    await page.route(routePattern, async (route) => {
      if (route.request().method() === 'POST') postCount += 1;
      else {
        if (holdList) {
          holdList = false;
          listSeen.resolve();
          await listGate.promise;
        }
        if (listsToFail > 0) {
          listsToFail -= 1;
          failedLists += 1;
          return route.fulfill({ status: 503, json: { error: { message: 'list unavailable' } } });
        }
      }
      return route.continue();
    });

    await p.getByLabel('New database title').fill(`Retry ${runId}`);
    await p.getByTestId('new-column-name').fill('Foo');
    await p.getByTestId('add-column-button').click();
    for (const dup of ['Foo', 'Name']) {
      await p.getByLabel('Text property name').fill(dup);
      await createBtn.click();
      await expect(createError).toHaveText(`Duplicate column name: ${dup}`);
      expect(postCount).toBe(0);
      await expect(p.getByTestId('pending-column')).toHaveCount(1);
    }

    await p.getByLabel('Text property name').fill('Extra');
    listsToFail = 2;
    holdList = true;
    await createBtn.click();
    const partialMsg = 'Database created, but refreshing list failed. Retry loading databases.';
    try {
      await listSeen.promise;
      await expect(createBtn).toBeDisabled();
      await expect(p.getByTestId('add-column-button')).toBeDisabled();
      await expect(p.getByTestId('new-column-name')).toBeDisabled();
      await expect(p.getByTestId('new-column-type')).toBeDisabled();
      await expect(p.getByLabel('New database title')).toBeDisabled();
      await expect(p.getByLabel('Text property name')).toBeDisabled();
      await expect(p.getByTestId('pending-column')).toHaveText('Foo (text)');
    } finally {
      listGate.resolve();
    }
    await expect(createError).toHaveText(partialMsg);
    expect(postCount).toBe(1);
    await expect(createBtn).toBeDisabled();
    await expect(dbSelect).toHaveValue('');
    await expect(p.getByTestId('add-column-button')).toBeDisabled();
    await expect(p.getByTestId('new-column-name')).toBeDisabled();
    await expect(p.getByTestId('new-column-type')).toBeDisabled();
    await p.getByTestId('add-column-button').dispatchEvent('click');
    await expect(createError).toHaveText(partialMsg);
    await expect(p.getByTestId('pending-column')).toHaveText('Foo (text)');
    await expect(retryBtn).toBeEnabled();

    await retryBtn.click();
    await expect.poll(() => failedLists).toBe(2);
    await expect(retryBtn).toBeEnabled();
    await expect(createError).toHaveText(partialMsg);
    await expect(createBtn).toBeDisabled();
    await expect(p.getByTestId('add-column-button')).toBeDisabled();
    await expect(p.getByLabel('New database title')).toHaveValue(`Retry ${runId}`);
    await expect(p.getByLabel('Text property name')).toHaveValue('Extra');
    await expect(p.getByTestId('pending-column')).toHaveText('Foo (text)');

    await retryBtn.click();
    await expect(createError).toHaveCount(0);
    await expect(p.getByTestId('db-error')).toHaveCount(0);
    await expect(createBtn).toBeEnabled();
    await expect(dbSelect).not.toHaveValue('');
    const dsId = await dbSelect.inputValue();
    expect(new URL(page.url()).searchParams.get('db')).toBe(dsId);
    await expect(p.locator('table[aria-label="Database rows"] th')).toHaveText([
      'Name',
      'Extra',
      'Foo',
    ]);
    await expect(p.getByLabel('New database title')).toHaveValue('');
    await expect(p.getByLabel('Text property name')).toHaveValue('');
    await expect(p.getByTestId('new-column-name')).toHaveValue('');
    await expect(p.getByTestId('pending-column')).toHaveCount(0);
    expect(postCount).toBe(1);
  } finally {
    try {
      for (const id of workspaceIds) await pool.query('DELETE FROM workspaces WHERE id = $1', [id]);
    } finally {
      await pool.end();
    }
  }
});

test('table loads are sequenced, row errors clear on database switch, and starts_with trims', async ({
  page,
}) => {
  const runId = randomBytes(4).toString('hex');
  const pool = new Pool({ connectionString: pgAdminUrl, max: 1 });
  const workspaceIds: string[] = [];
  try {
    await switchToSubject(page, 'alice');
    const wsId = await createWorkspace(page, `ws-seq-${runId}`, `ws-seq-${runId}`);
    workspaceIds.push(wsId);
    await selectWorkspace(page, wsId);

    const p = page.locator('section[aria-label="Databases"]');
    const table = p.locator('table[aria-label="Database rows"]');
    const dbSelect = p.locator('#database-select');
    const count = p.getByTestId('db-rows-count');
    const rowAddError = p.getByTestId('row-add-error');
    const filterError = p.getByTestId('filter-error');
    const addBtn = p.getByRole('button', { name: 'Add row', exact: true });
    const applyBtn = p.getByRole('button', { name: 'Apply filter and sort', exact: true });
    const filterProp = p.getByLabel('Filter property');
    const filterOp = p.getByLabel('Filter operator');
    const filterVal = p.getByLabel('Filter value');

    await p.getByLabel('New database title').fill(`SeqA ${runId}`);
    await p.getByLabel('Number property name').fill('Points');
    await p.getByRole('button', { name: 'Create database', exact: true }).click();
    await expect(p.getByLabel('Row Points')).toBeVisible();
    const dsA = await dbSelect.inputValue();

    await p.getByLabel('Row Name').fill('RowAlpha');
    await p.getByLabel('Row Points').fill('3');
    await addBtn.click();
    await expect(count).toHaveText('1');
    await p.getByLabel('Row Name').fill('RowBeta');
    await p.getByLabel('Row Points').fill('10');
    await addBtn.click();
    await expect(count).toHaveText('2');

    await addBtn.click();
    await expect(rowAddError).toBeVisible();
    await p.getByLabel('New database title').fill(`SeqB ${runId}`);
    await p.getByRole('button', { name: 'Create database', exact: true }).click();
    await expect(dbSelect).not.toHaveValue(dsA);
    await expect(rowAddError).toHaveCount(0);
    await expect(p.getByTestId('db-error')).toHaveCount(0);
    const dsB = await dbSelect.inputValue();

    await dbSelect.selectOption(dsA);
    await expect(count).toHaveText('2');
    await expect(rowAddError).toHaveCount(0);
    await addBtn.click();
    await expect(rowAddError).toBeVisible();
    await dbSelect.selectOption(dsB);
    await expect(dbSelect).toHaveValue(dsB);
    await expect(rowAddError).toHaveCount(0);
    await dbSelect.selectOption(dsA);
    await expect(count).toHaveText('2');
    await addBtn.click();
    await expect(rowAddError).toBeVisible();
    await dbSelect.selectOption('');
    await expect(dbSelect).toHaveValue('');
    await expect(rowAddError).toHaveCount(0);
    await dbSelect.selectOption(dsA);
    await expect(count).toHaveText('2');

    let startsWithFetches = 0;
    const onRequest = (req: { method(): string; url(): string }): void => {
      if (req.method() !== 'GET') return;
      const u = new URL(req.url());
      if (u.pathname.endsWith('/rows') && u.searchParams.get('op') === 'starts_with') {
        startsWithFetches += 1;
      }
    };
    page.on('request', onRequest);
    await filterProp.selectOption('Name');
    await filterOp.selectOption('starts_with');
    await filterVal.fill('   ');
    await applyBtn.click();
    await expect(filterError).toHaveText('Filter value must not be empty for starts_with');
    await afterNextPaint(page);
    expect(startsWithFetches).toBe(0);
    await expect(count).toHaveText('2');

    await filterVal.fill('RowAl');
    await applyBtn.click();
    await expect.poll(() => startsWithFetches).toBe(1);
    await expect(count).toHaveText('1');
    await expect(table).toContainText('RowAlpha');
    await expect(filterError).toHaveCount(0);
    await filterProp.selectOption('');
    await applyBtn.click();
    await expect(count).toHaveText('2');
    page.off('request', onRequest);

    const rowsPathA = `/v1/workspaces/${wsId}/data-sources/${dsA}/rows`;
    const rowsMatcher = (url: URL): boolean => url.pathname === rowsPathA;
    const gate1 = deferred();
    const seen1 = deferred();
    let hold1 = true;
    await page.route(rowsMatcher, async (route) => {
      const req = route.request();
      if (req.method() === 'GET' && hold1 && !new URL(req.url()).searchParams.has('filterProp')) {
        hold1 = false;
        const snapshot = await route.fetch();
        seen1.resolve();
        await gate1.promise;
        return route.fulfill({ response: snapshot });
      }
      return route.continue();
    });
    try {
      await dbSelect.selectOption(dsB);
      await dbSelect.selectOption(dsA);
      await seen1.promise;

      await filterProp.selectOption('Points');
      await filterOp.selectOption('gte');
      await filterVal.fill('5');
      await applyBtn.click();
      await expect(count).toHaveText('1');
      await expect(table).toContainText('RowBeta');
      await expect(table).not.toContainText('RowAlpha');

      const lateResp1 = page.waitForResponse(
        (r) => r.request().method() === 'GET' && new URL(r.url()).pathname === rowsPathA,
      );
      gate1.resolve();
      await lateResp1;
      await afterNextPaint(page);
      await expect(count).toHaveText('1');
      await expect(table).not.toContainText('RowAlpha');
      await page.unroute(rowsMatcher);

      const gate2 = deferred();
      const seen2 = deferred();
      let hold2 = true;
      await page.route(rowsMatcher, async (route) => {
        const req = route.request();
        if (req.method() === 'GET' && hold2 && !new URL(req.url()).searchParams.has('filterProp')) {
          hold2 = false;
          const snapshot = await route.fetch();
          seen2.resolve();
          await gate2.promise;
          return route.fulfill({ response: snapshot });
        }
        return route.continue();
      });
      try {
        await dbSelect.selectOption(dsB);
        await dbSelect.selectOption(dsA);
        await seen2.promise;

        await p.getByLabel('Row Name').fill('RowGamma');
        await p.getByLabel('Row Points').fill('7');
        await addBtn.click();
        await expect(count).toHaveText('3');
        await expect(table).toContainText('RowGamma');

        const lateResp2 = page.waitForResponse(
          (r) => r.request().method() === 'GET' && new URL(r.url()).pathname === rowsPathA,
        );
        gate2.resolve();
        await lateResp2;
        await afterNextPaint(page);
        await expect(count).toHaveText('3');
        await expect(table).toContainText('RowGamma');
      } finally {
        gate2.resolve();
        await page.unroute(rowsMatcher);
      }
    } finally {
      gate1.resolve();
      await page.unroute(rowsMatcher);
    }

    const startsWithUrls: string[] = [];
    let badRowGets = 0;
    const onSwReq = (req: { method(): string; url(): string }): void => {
      if (req.method() !== 'GET') return;
      const u = new URL(req.url());
      if (u.pathname === rowsPathA && u.searchParams.get('op') === 'starts_with') {
        startsWithUrls.push(u.search);
      }
    };
    const onRowResp = (resp: Response): void => {
      const u = new URL(resp.url());
      if (resp.request().method() === 'GET' && u.pathname === rowsPathA && resp.status() >= 400) {
        badRowGets += 1;
      }
    };
    page.on('request', onSwReq);
    page.on('response', onRowResp);
    try {
      await filterProp.selectOption('Points');
      await filterOp.selectOption('gte');
      await filterVal.fill('10');
      await applyBtn.click();
      await expect(count).toHaveText('1');
      await expect(table).toContainText('RowBeta');

      await filterProp.selectOption('Name');
      await filterOp.selectOption('starts_with');
      await filterVal.fill('   ');
      await applyBtn.click();
      await expect(filterError).toHaveText('Filter value must not be empty for starts_with');
      await afterNextPaint(page);
      expect(startsWithUrls).toEqual([]);
      await expect(count).toHaveText('1');

      await p.getByLabel('Row Name').fill('RowDelta');
      await p.getByLabel('Row Points').fill('12');
      await addBtn.click();
      await expect(p.getByLabel('Row Name')).toHaveValue('');
      await expect(rowAddError).toHaveCount(0);
      await expect(p.getByTestId('list-error')).toHaveCount(0);
      await expect(count).toHaveText('2');
      await expect(table).toContainText('RowBeta');
      await expect(table).toContainText('RowDelta');
      await expect(table).not.toContainText('RowAlpha');
      await expect(table).not.toContainText('RowGamma');
      expect(startsWithUrls).toEqual([]);
      expect(badRowGets).toBe(0);
      await expect(filterError).toHaveText('Filter value must not be empty for starts_with');
    } finally {
      page.off('request', onSwReq);
      page.off('response', onRowResp);
    }

    await filterProp.selectOption('');
    await applyBtn.click();
    await expect(count).toHaveText('4');
    await expect(table).toContainText('RowDelta');
  } finally {
    try {
      for (const id of workspaceIds) await pool.query('DELETE FROM workspaces WHERE id = $1', [id]);
    } finally {
      await pool.end();
    }
  }
});

test('post-add listRows refresh failure uses list channel without row-add-error', async ({
  page,
  request,
}) => {
  const runId = randomBytes(4).toString('hex');
  const pool = new Pool({ connectionString: pgAdminUrl, max: 1 });
  const workspaceIds: string[] = [];
  try {
    await switchToSubject(page, 'alice');
    const wsId = await createWorkspace(page, `ws-rf-${runId}`, `ws-rf-${runId}`);
    workspaceIds.push(wsId);
    await selectWorkspace(page, wsId);

    const p = page.locator('section[aria-label="Databases"]');
    const table = p.locator('table[aria-label="Database rows"]');
    await p.getByLabel('New database title').fill(`Refresh ${runId}`);
    const firstRowsLoad = page.waitForResponse(
      (r) =>
        r.request().method() === 'GET' &&
        r.url().includes('/data-sources/') &&
        new URL(r.url()).pathname.endsWith('/rows'),
    );
    await p.getByRole('button', { name: 'Create database', exact: true }).click();
    await firstRowsLoad;
    await expect(p.getByLabel('Row Name')).toBeVisible();
    const dbSelect = p.locator('#database-select');
    const dsId = await dbSelect.inputValue();
    await expect(dbSelect).toHaveValue(dsId);

    const rowsPath = `/v1/workspaces/${wsId}/data-sources/${dsId}/rows`;
    let failRefresh = false;
    let failedGets = 0;
    const rowsMatcher = (url: URL): boolean => url.pathname === rowsPath;
    await page.route(rowsMatcher, async (route) => {
      if (route.request().method() === 'GET' && failRefresh) {
        failRefresh = false;
        failedGets += 1;
        return route.fulfill({ status: 503, json: { error: { message: 'refresh unavailable' } } });
      }
      return route.continue();
    });
    try {
      await p.getByLabel('Row Name').fill('OnlyOnce');
      failRefresh = true;
      await p.getByRole('button', { name: 'Add row', exact: true }).click();

      await expect(p.getByTestId('list-error')).toHaveText('refresh unavailable');
      await expect(p.getByTestId('row-add-error')).toHaveCount(0);
      await expect(p.getByLabel('Row Name')).toHaveValue('');
      expect(failedGets).toBe(1);

      await dbSelect.selectOption('');
      await dbSelect.selectOption(dsId);
      await expect(p.getByTestId('list-error')).toHaveCount(0);
      await expect(p.getByTestId('db-rows-count')).toHaveText('1');
      await expect(table.locator('tbody tr', { hasText: 'OnlyOnce' })).toHaveCount(1);

      const resp = await request.get(rowsPath, {
        headers: { authorization: 'Bearer stub:alice' },
      });
      expect(resp.ok()).toBe(true);
      expect(((await resp.json()) as { rows: unknown[] }).rows).toHaveLength(1);
    } finally {
      failRefresh = false;
      await page.unroute(rowsMatcher);
    }
  } finally {
    try {
      for (const id of workspaceIds) await pool.query('DELETE FROM workspaces WHERE id = $1', [id]);
    } finally {
      await pool.end();
    }
  }
});

test('filter errors survive post-add refresh while newer filters still suppress stale errors', async ({
  page,
}) => {
  const runId = randomBytes(4).toString('hex');
  const pool = new Pool({ connectionString: pgAdminUrl, max: 1 });
  const workspaceIds: string[] = [];
  try {
    await switchToSubject(page, 'alice');
    const wsId = await createWorkspace(page, `ws-fo-${runId}`, `ws-fo-${runId}`);
    workspaceIds.push(wsId);
    await selectWorkspace(page, wsId);

    const p = page.locator('section[aria-label="Databases"]');
    const table = p.locator('table[aria-label="Database rows"]');
    const dbSelect = p.locator('#database-select');
    const count = p.getByTestId('db-rows-count');
    const filterError = p.getByTestId('filter-error');
    const listError = p.getByTestId('list-error');
    const rowAddError = p.getByTestId('row-add-error');
    const dbError = p.getByTestId('db-error');
    const addBtn = p.getByRole('button', { name: 'Add row', exact: true });
    const applyBtn = p.getByRole('button', { name: 'Apply filter and sort', exact: true });
    const filterProp = p.getByLabel('Filter property');
    const filterOp = p.getByLabel('Filter operator');
    const filterVal = p.getByLabel('Filter value');

    await p.getByLabel('New database title').fill(`FO ${runId}`);
    await p.getByLabel('Number property name').fill('Points');
    await p.getByRole('button', { name: 'Create database', exact: true }).click();
    await expect(p.getByLabel('Row Points')).toBeVisible();
    const dsId = await dbSelect.inputValue();

    await p.getByLabel('Row Name').fill('RowAlpha');
    await p.getByLabel('Row Points').fill('3');
    await addBtn.click();
    await expect(count).toHaveText('1');
    await p.getByLabel('Row Name').fill('RowBeta');
    await p.getByLabel('Row Points').fill('10');
    await addBtn.click();
    await expect(count).toHaveText('2');

    await filterProp.selectOption('Points');
    await filterOp.selectOption('gte');
    await filterVal.fill('5');

    const rowsPath = `/v1/workspaces/${wsId}/data-sources/${dsId}/rows`;
    const rowsMatcher = (url: URL): boolean => url.pathname === rowsPath;
    const gate1 = deferred();
    const seen1 = deferred();
    let hold1 = true;
    await page.route(rowsMatcher, async (route) => {
      const req = route.request();
      if (req.method() === 'GET' && hold1 && new URL(req.url()).searchParams.get('value') === '5') {
        hold1 = false;
        seen1.resolve();
        await gate1.promise;
        return route.fulfill({ status: 503, json: { error: { message: `filter boom ${runId}` } } });
      }
      return route.continue();
    });
    try {
      await applyBtn.click();
      await seen1.promise;

      await p.getByLabel('Row Name').fill('RowGamma');
      await p.getByLabel('Row Points').fill('7');
      await addBtn.click();
      await expect(count).toHaveText('2');
      await expect(table).toContainText('RowGamma');
      await expect(table).toContainText('RowBeta');
      await expect(filterError).toHaveCount(0);

      const lateResp = page.waitForResponse(
        (r) =>
          r.request().method() === 'GET' &&
          new URL(r.url()).pathname === rowsPath &&
          new URL(r.url()).searchParams.get('value') === '5',
      );
      gate1.resolve();
      expect((await lateResp).status()).toBe(503);
      await expect(filterError).toHaveText(`filter boom ${runId}`);
      await expect(rowAddError).toHaveCount(0);
      await expect(listError).toHaveCount(0);
      await expect(count).toHaveText('2');
      await expect(table).toContainText('RowGamma');
      await expect(table).toContainText('RowBeta');
      await expect(table).not.toContainText('RowAlpha');
    } finally {
      gate1.resolve();
      await page.unroute(rowsMatcher);
    }

    const gate2 = deferred();
    const seen2 = deferred();
    let hold2 = true;
    await page.route(rowsMatcher, async (route) => {
      const req = route.request();
      if (
        req.method() === 'GET' &&
        hold2 &&
        new URL(req.url()).searchParams.get('value') === '99'
      ) {
        hold2 = false;
        seen2.resolve();
        await gate2.promise;
        return route.fulfill({
          status: 503,
          json: { error: { message: `stale filter boom ${runId}` } },
        });
      }
      return route.continue();
    });
    try {
      await filterVal.fill('99');
      await applyBtn.click();
      await seen2.promise;
      await expect(filterError).toHaveCount(0);

      await filterVal.fill('5');
      await applyBtn.click();
      await expect(count).toHaveText('2');
      await expect(table).toContainText('RowBeta');

      const staleResp = page.waitForResponse(
        (r) =>
          r.request().method() === 'GET' &&
          new URL(r.url()).pathname === rowsPath &&
          new URL(r.url()).searchParams.get('value') === '99',
      );
      gate2.resolve();
      expect((await staleResp).status()).toBe(503);
      await afterNextPaint(page);
      await expect(filterError).toHaveCount(0);
      await expect(dbError).toHaveCount(0);
      await expect(count).toHaveText('2');
      await expect(table).toContainText('RowBeta');
      await expect(table).toContainText('RowGamma');
    } finally {
      gate2.resolve();
      await page.unroute(rowsMatcher);
    }
  } finally {
    try {
      for (const id of workspaceIds) await pool.query('DELETE FROM workspaces WHERE id = $1', [id]);
    } finally {
      await pool.end();
    }
  }
});
