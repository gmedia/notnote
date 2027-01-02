import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { randomBytes } from 'node:crypto';
import { closeDialog, openSettings, switchStubUser } from './shell-helpers.ts';
import { apiOrigin } from './stack-config.ts';

const section = (page: Page) => page.getByRole('region', { name: 'API tokens', exact: true });
const button = (page: Page, name: string) =>
  section(page).getByRole('button', { name, exact: true });
const nameField = (page: Page) => section(page).getByLabel('Token name', { exact: true });
const tokenRow = (page: Page, name: string) =>
  section(page)
    .getByTestId('api-token-row')
    .filter({ has: page.getByText(name, { exact: true }) });

async function openTokens(page: Page): Promise<void> {
  await openSettings(page);
  await expect(page.getByTestId('api-tokens-status')).toHaveAttribute('data-state', 'ready');
}

/** From the test, not from the browser, so that nothing but the token signs the request. */
const statusWith = async (token: string): Promise<number> =>
  (await fetch(`${apiOrigin}/v1/workspaces`, { headers: { authorization: `Bearer ${token}` } }))
    .status;

test('a user creates, uses and revokes an API token in the settings', async ({ page, request }) => {
  const runId = randomBytes(4).toString('hex');
  const name = `Deploy ${runId}`;
  // The API stores a stub user with their first workspace, and only a stored user can have tokens.
  const workspace = await request.post('/v1/workspaces', {
    headers: { authorization: 'Bearer stub:alice' },
    data: { name: `tokens-${runId}`, slug: `tokens-${runId}` },
  });
  expect(workspace.status()).toBe(201);

  await page.goto('/');
  await switchStubUser(page, 'alice');
  await openTokens(page);
  const row = tokenRow(page, name);

  await test.step('a name is needed', async () => {
    const methods: string[] = [];
    page.on('request', (request) => {
      if (request.url().endsWith('/v1/auth/tokens')) methods.push(request.method());
    });
    await nameField(page).fill('   ');
    await button(page, 'Create token').click();
    await expect(page.getByTestId('api-token-create-error')).toHaveText(
      'Enter a name for the token',
    );
    expect(methods).not.toContain('POST');
  });

  const token = await test.step('create a token', async () => {
    await nameField(page).fill(name);
    await nameField(page).press('Enter');
    const value = page.getByTestId('new-api-token-value');
    await expect(value).toHaveText(/^ntn_[A-Za-z0-9_-]{43}$/);
    const plaintext = (await value.textContent()) ?? '';
    await expect(nameField(page)).toHaveValue('');
    await expect(page.getByTestId('api-token-create-error')).toHaveCount(0);
    await expect(row.getByTestId('api-token-name')).toHaveText(name);
    await expect(row.getByTestId('api-token-prefix')).toHaveText(plaintext.slice(0, 12));
    await expect(row.getByTestId('api-token-last-used')).toHaveText('Never used');
    await expect(row).not.toContainText(plaintext);
    return plaintext;
  });

  await test.step('copy the token', async () => {
    await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
    await button(page, 'Copy token').click();
    await expect(page.getByTestId('copy-token-status')).toHaveText('Copied');
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(token);
  });

  await test.step('the token works, and the list says that it was used', async () => {
    expect(await statusWith(token)).toBe(200);
    await closeDialog(page);
    await openTokens(page);
    await expect(row.getByTestId('api-token-last-used')).toContainText('Last used');
  });

  await test.step('the token is gone from the page after Done', async () => {
    await page.getByTestId('dismiss-new-token').click();
    await expect(page.getByTestId('new-api-token')).toHaveCount(0);
    await expect(nameField(page)).toBeFocused();
    const expectForgotten = async (): Promise<void> => {
      expect(await page.content()).not.toContain(token);
      const stored = await page.evaluate(() => JSON.stringify([localStorage, sessionStorage]));
      expect(stored).not.toContain(token);
    };
    await expectForgotten();
    await page.reload();
    await switchStubUser(page, 'alice');
    await openTokens(page);
    await expect(row).toBeVisible();
    await expect(page.getByTestId('new-api-token')).toHaveCount(0);
    await expectForgotten();
  });

  await test.step('another user does not see it', async () => {
    await switchStubUser(page, 'bob');
    await openTokens(page);
    await expect(row).toHaveCount(0);
    await switchStubUser(page, 'alice');
    await openTokens(page);
  });

  await test.step('revoke it after a confirmation', async () => {
    await button(page, `Revoke token ${name}`).click();
    await expect(button(page, 'Cancel')).toBeFocused();
    expect(await statusWith(token)).toBe(200);
    await button(page, `Confirm revoke token ${name}`).click();
    await expect(row).toHaveCount(0);
    expect(await statusWith(token)).toBe(401);
  });
});
