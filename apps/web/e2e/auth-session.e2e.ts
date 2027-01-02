import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { workspaceSwitcher } from './shell-helpers.ts';

/** The API of the test stack has no OIDC provider, so the browser gets these answers instead. */
async function useOidc(page: Page, user: Record<string, string> | null): Promise<void> {
  await page.route('**/v1/auth/config', (route) =>
    route.fulfill({
      json: { oidc: true, stub: false, providerName: 'Keycloak', loginUrl: '/v1/auth/login' },
    }),
  );
  await page.route('**/v1/auth/session', (route) =>
    user === null
      ? route.fulfill({
          status: 401,
          json: { error: { code: 'invalid_token', message: 'Missing or invalid session cookie' } },
        })
      : route.fulfill({ json: { user } }),
  );
}

const appHeading = (page: Page) => page.getByRole('heading', { name: 'NotNote', exact: true });
const settingsButton = (page: Page) =>
  page.getByRole('button', { name: 'Settings & import', exact: true });

async function expectSignInScreen(page: Page): Promise<void> {
  await expect(page.getByTestId('sign-in-screen')).toBeVisible();
  await expect(appHeading(page)).toBeVisible();
  await expect(
    page.getByRole('link', { name: 'Sign in with Keycloak', exact: true }),
  ).toHaveAttribute('href', '/v1/auth/login');
  await expect(page.getByRole('button', { name: 'Use stub login' })).toHaveCount(0);
  await expect(workspaceSwitcher(page)).toHaveCount(0);
  await expect(settingsButton(page)).toHaveCount(0);
}

test('OIDC without a session asks to sign in', async ({ page }) => {
  await useOidc(page, null);
  await page.goto('/');
  await expectSignInScreen(page);
});

test('OIDC with a session opens the app, names the user and signs out', async ({ page }) => {
  const userId = randomUUID();
  await useOidc(page, { id: userId, displayName: 'Arief Test', email: 'arief@example.test' });
  const subjects: (string | undefined)[] = [];
  await page.route('**/v1/workspaces', (route) => {
    subjects.push(route.request().headers()['authorization']);
    return route.fulfill({ json: [] });
  });
  const logoutMethods: string[] = [];
  await page.route('**/v1/auth/logout', (route) => {
    logoutMethods.push(route.request().method());
    return route.fulfill({ status: 204 });
  });

  await page.goto('/');
  await expect(page.locator('[data-state="workspaces-empty"]')).toBeVisible();
  await expect(appHeading(page)).toBeVisible();
  expect(subjects).toEqual([`Bearer stub:${userId}`]);

  await settingsButton(page).click();
  await expect(page.getByRole('heading', { name: 'Account', exact: true })).toBeVisible();
  await expect(page.getByText('Arief Test', { exact: true })).toBeVisible();
  await expect(page.getByText('arief@example.test', { exact: true })).toBeVisible();
  await expect(page.getByLabel('Stub user subject')).toHaveCount(0);

  await page.getByRole('button', { name: 'Sign out', exact: true }).click();
  await expectSignInScreen(page);
  expect(logoutMethods).toEqual(['POST']);
});
