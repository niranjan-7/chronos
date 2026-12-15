import { expect, test } from '@playwright/test';
import {
  ACME,
  ACME_ADMIN,
  DAVID,
  SARAH,
  api,
  deleteAllHolidays,
  deleteAllWebhookEndpoints,
  setAgentStatus,
  setCalendarTimezone,
  tokenFor,
  uniqueTitle,
} from './support/api';
import { switchPersona } from './support/ui';

/**
 * Regression tests for UI controls that used to pretend to work: they updated local state (or did nothing)
 * and swallowed API failures. Every control here must change real server state, and must say so when it can't.
 */

test.describe('agent availability toggle', () => {
  test.afterEach(async () => {
    await setAgentStatus(SARAH.id, 'ONLINE');
  });

  test('is stored by the API, and the server value is shown after signing in again', async ({ page }) => {
    const sarah = await tokenFor(ACME.id, SARAH.id);
    await page.goto('/workspace');
    await switchPersona(page, 'Acme Corp', 'Sarah Chen');

    await page.getByRole('button', { name: 'BUSY', exact: true }).click();
    await expect(page.getByRole('button', { name: 'BUSY', exact: true })).toHaveAttribute('aria-pressed', 'true');
    await expect.poll(async () => (await api<{ status: string }>(sarah, 'GET', '/users/me')).status).toBe('BUSY');

    // a fresh page load signs in again and must show what the server (and therefore routing) believes
    await page.reload();
    await switchPersona(page, 'Acme Corp', 'Sarah Chen');
    await expect(page.getByRole('button', { name: 'BUSY', exact: true })).toHaveAttribute('aria-pressed', 'true');
    await expect(page.getByRole('button', { name: 'ONLINE', exact: true })).toHaveAttribute('aria-pressed', 'false');
  });

  test('going OFFLINE takes the agent out of routing and disables claiming', async ({ page }) => {
    const sarah = await tokenFor(ACME.id, SARAH.id);
    await page.goto('/workspace');
    await switchPersona(page, 'Acme Corp', 'Sarah Chen');
    await expect(page.getByRole('button', { name: /Claim Next High-Priority Ticket/ })).toBeEnabled();

    await page.getByRole('button', { name: 'OFFLINE', exact: true }).click();
    await expect(page.getByRole('button', { name: /Claim Next High-Priority Ticket/ })).toBeDisabled();
    await expect.poll(async () => (await api<{ status: string }>(sarah, 'GET', '/users/me')).status).toBe('OFFLINE');
  });

  test('a refused change is rolled back and explained, never shown as done', async ({ page }) => {
    const sarah = await tokenFor(ACME.id, SARAH.id);
    await page.goto('/workspace');
    await switchPersona(page, 'Acme Corp', 'Sarah Chen');

    await page.route('**/routing/agents/*/status', (route) =>
      route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ message: 'Routing is down' }) }),
    );
    await page.getByRole('button', { name: 'BUSY', exact: true }).click();

    await expect(page.getByRole('alert').filter({ hasText: 'Routing is down' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'ONLINE', exact: true })).toHaveAttribute('aria-pressed', 'true');
    expect((await api<{ status: string }>(sarah, 'GET', '/users/me')).status).toBe('ONLINE');
  });

  test("an agent cannot change a colleague's status through the API", async () => {
    const sarah = await tokenFor(ACME.id, SARAH.id);
    await expect(api(sarah, 'PATCH', `/routing/agents/${DAVID.id}/status`, { status: 'OFFLINE' })).rejects.toThrow(/403/);
  });
});

test.describe('webhook endpoints console', () => {
  test.beforeEach(deleteAllWebhookEndpoints);
  test.afterEach(deleteAllWebhookEndpoints);

  test('shows only real endpoints: no hard-coded demo entries', async ({ page }) => {
    await page.goto('/admin/webhooks');
    await expect(page.getByText(/No webhook endpoints registered yet/)).toBeVisible();
    for (const demo of ['hooks.slack.com', 'events.pagerduty.com', 'crm-unreachable-internal.acme.corp']) {
      await expect(page.getByText(demo)).toHaveCount(0);
    }
  });

  test('"Register Webhook" creates a real endpoint and shows its signing secret once', async ({ page }) => {
    const admin = await tokenFor(ACME.id, ACME_ADMIN.id);
    const url = `https://hooks.example.com/${uniqueTitle('wh').replace(/\s+/g, '-')}`;

    await page.goto('/admin/webhooks');
    await page.getByRole('button', { name: 'Register Webhook' }).click();
    await page.getByLabel('Endpoint URL').fill(url);
    await page.getByRole('button', { name: 'Register', exact: true }).click();

    // the one-time secret is shown...
    const secretBox = page.getByRole('status').locator('code');
    await expect(secretBox).toHaveText(/^sec_[0-9a-f]{48}$/);
    const secret = (await secretBox.innerText()).trim();
    // ...and the endpoint is a real stored row with a healthy circuit
    await expect(page.getByText(url, { exact: true })).toBeVisible(); // the endpoint card (the banner has more text)
    await expect(page.getByText('CLOSED (Healthy)')).toBeVisible();
    const stored = await api<any[]>(admin, 'GET', '/webhooks/endpoints');
    expect(stored.map((e) => e.url)).toContain(url);
    // the secret is encrypted at rest and never returned again
    expect(JSON.stringify(stored)).not.toContain(secret);

    await page.getByRole('button', { name: 'I have saved it' }).click();
    await expect(page.getByText(secret)).toHaveCount(0);
  });

  test('an internal or metadata address is refused with the server\'s reason, and nothing is created', async ({ page }) => {
    const admin = await tokenFor(ACME.id, ACME_ADMIN.id);
    await page.goto('/admin/webhooks');
    await page.getByRole('button', { name: 'Register Webhook' }).click();
    await page.getByLabel('Endpoint URL').fill('http://169.254.169.254/latest/meta-data/');
    await page.getByRole('button', { name: 'Register', exact: true }).click();

    await expect(page.getByRole('dialog').getByRole('alert')).toContainText(/private|loopback|link-local|reserved|https/i);
    expect(await api<any[]>(admin, 'GET', '/webhooks/endpoints')).toHaveLength(0);
  });

  test('tripping and resetting the circuit changes the real Redis circuit state', async ({ page }) => {
    const admin = await tokenFor(ACME.id, ACME_ADMIN.id);
    const created = await api<{ id: string }>(admin, 'POST', '/webhooks/endpoints', { url: 'https://hooks.example.com/circuit' });
    const circuit = async () =>
      (await api<any[]>(admin, 'GET', '/webhooks/endpoints')).find((e) => e.id === created.id).liveCircuit.state;

    await page.goto('/admin/webhooks');
    await expect(page.getByText('CLOSED (Healthy)')).toBeVisible();

    await page.getByRole('button', { name: /Trip Circuit/ }).click();
    await expect(page.getByText('OPEN (Tripped)')).toBeVisible();
    await expect.poll(circuit).toBe('OPEN');

    await page.getByRole('button', { name: /Reset Circuit to CLOSED/ }).click();
    await expect(page.getByText('CLOSED (Healthy)')).toBeVisible();
    await expect.poll(circuit).toBe('CLOSED');
  });

  test('a failed action is reported and the circuit shown is not changed', async ({ page }) => {
    const admin = await tokenFor(ACME.id, ACME_ADMIN.id);
    await api(admin, 'POST', '/webhooks/endpoints', { url: 'https://hooks.example.com/failing' });

    await page.goto('/admin/webhooks');
    await expect(page.getByText('CLOSED (Healthy)')).toBeVisible();
    await page.route('**/circuit/trip', (route) =>
      route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ message: 'Redis unavailable' }) }),
    );
    await page.getByRole('button', { name: /Trip Circuit/ }).click();

    await expect(page.getByRole('alert').filter({ hasText: 'Redis unavailable' })).toBeVisible();
    await expect(page.getByText('CLOSED (Healthy)')).toBeVisible();
    await expect(page.getByText('OPEN (Tripped)')).toHaveCount(0);
  });

  test('an agent is told that administrator access is required instead of seeing a fake console', async ({ page }) => {
    await page.goto('/admin/webhooks');
    await switchPersona(page, 'Acme Corp', 'Sarah Chen');
    await expect(page.getByRole('alert').filter({ hasText: /requires a tenant administrator/i })).toBeVisible();
  });
});

test.describe('business calendar page', () => {
  test.beforeEach(deleteAllHolidays);
  test.afterEach(async () => {
    await deleteAllHolidays();
    await setCalendarTimezone('America/New_York');
  });

  test('a saved timezone is what the page shows after a reload', async ({ page }) => {
    await page.goto('/admin/calendars');
    await page.locator('select').first().selectOption('Asia/Kolkata');
    await page.getByRole('button', { name: 'Save Policy' }).click();
    await expect(page.getByText('successfully saved to database')).toBeVisible();

    await page.reload();
    await expect(page.locator('select').first()).toHaveValue('Asia/Kolkata');
  });

  test('a failed save is reported as not saved: no success message, nothing stored', async ({ page }) => {
    const admin = await tokenFor(ACME.id, ACME_ADMIN.id);
    await page.goto('/admin/calendars');
    await page.route('**/tenants/*/calendar', (route) =>
      route.request().method() === 'PUT'
        ? route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ message: 'Database unavailable' }) })
        : route.continue(),
    );
    await page.locator('select').first().selectOption('Asia/Tokyo');
    await page.getByRole('button', { name: 'Save Policy' }).click();

    await expect(page.getByRole('alert').filter({ hasText: 'Not saved: Database unavailable' })).toBeVisible();
    await expect(page.getByText('successfully saved to database')).toHaveCount(0);
    await expect(page.getByText('saved locally')).toHaveCount(0);
    const stored = await api<any>(admin, 'GET', `/tenants/${ACME.id}/calendar`);
    expect(JSON.stringify(stored)).not.toContain('Asia/Tokyo');
  });

  test('holidays are real: no demo list, additions and removals persist across reloads', async ({ page }) => {
    const admin = await tokenFor(ACME.id, ACME_ADMIN.id);
    await page.goto('/admin/calendars');
    await expect(page.getByText('Thanksgiving Day')).toHaveCount(0); // the old hard-coded demo holidays

    await page.getByPlaceholder('Holiday Name (e.g., Labor Day)').fill('E2E Founders Day');
    await page.locator('input[type="date"]').fill('2030-01-15');
    await page.getByRole('button', { name: 'Add', exact: true }).click();
    await expect(page.getByText('E2E Founders Day')).toBeVisible();
    expect((await api<any[]>(admin, 'GET', `/tenants/${ACME.id}/holidays`)).map((h) => h.name)).toContain('E2E Founders Day');

    await page.reload();
    await expect(page.getByText('E2E Founders Day')).toBeVisible(); // it was really stored

    await page.getByTitle('Remove holiday').click();
    await expect(page.getByText('E2E Founders Day')).toHaveCount(0);
    expect(await api<any[]>(admin, 'GET', `/tenants/${ACME.id}/holidays`)).toHaveLength(0);
    await page.reload();
    await expect(page.getByText('E2E Founders Day')).toHaveCount(0);
  });

  test('a holiday that cannot be saved does not appear in the list', async ({ page }) => {
    await page.goto('/admin/calendars');
    await page.route('**/tenants/*/holidays', (route) =>
      route.request().method() === 'POST'
        ? route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ message: 'Could not store holiday' }) })
        : route.continue(),
    );
    await page.getByPlaceholder('Holiday Name (e.g., Labor Day)').fill('Phantom Day');
    await page.locator('input[type="date"]').fill('2030-02-02');
    await page.getByRole('button', { name: 'Add', exact: true }).click();

    await expect(page.getByRole('alert').filter({ hasText: 'Could not store holiday' })).toBeVisible();
    await expect(page.getByText('Phantom Day')).toHaveCount(0);
  });
});
