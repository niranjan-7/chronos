import { expect, test } from '@playwright/test';
import { ACME, ACME_ADMIN, STARK, api, tokenFor } from './support/api';
import { switchPersona, switcher } from './support/ui';

test.describe('admin pages', () => {
  test('the business calendar page saves the timezone policy to the database', async ({ page }) => {
    await page.goto('/admin/calendars');
    await expect(switcher(page, 'Acme Corp', 'Alex')).toBeVisible();

    await page.locator('select').first().selectOption('Asia/Kolkata');
    await page.getByRole('button', { name: 'Save Policy' }).click();
    await expect(page.getByText('successfully saved to database')).toBeVisible();

    // the value really reached PostgreSQL (the page also has a silent "saved locally" fallback)
    const admin = await tokenFor(ACME.id, ACME_ADMIN.id);
    const saved = await api<any>(admin, 'GET', `/tenants/${ACME.id}/calendar`);
    expect(JSON.stringify(saved)).toContain('Asia/Kolkata');
  });

  test("calendar settings are per tenant: switching tenants does not show or change another tenant's policy", async ({ page }) => {
    const admin = await tokenFor(ACME.id, ACME_ADMIN.id);
    const before = JSON.stringify(await api<any>(admin, 'GET', `/tenants/${ACME.id}/calendar`));

    await page.goto('/admin/calendars');
    await switchPersona(page, 'Stark Industries', 'Tony Stark');
    await page.locator('select').first().selectOption('Europe/London');
    await page.getByRole('button', { name: 'Save Policy' }).click();
    await expect(page.getByText('successfully saved to database')).toBeVisible();

    const stark = await tokenFor(STARK.id, STARK.personas[0].id);
    expect(JSON.stringify(await api<any>(stark, 'GET', `/tenants/${STARK.id}/calendar`))).toContain('Europe/London');
    expect(JSON.stringify(await api<any>(admin, 'GET', `/tenants/${ACME.id}/calendar`))).toBe(before);
  });

  test('a non-admin agent is refused by the API when saving a calendar', async ({ page }) => {
    await page.goto('/admin/calendars');
    await switchPersona(page, 'Acme Corp', 'Sarah Chen');
    await page.getByRole('button', { name: 'Save Policy' }).click();
    // the API answers 403 for agents; the page must not claim a database save happened
    await expect(page.getByText('successfully saved to database')).toHaveCount(0);
    await expect(page.getByRole('alert').filter({ hasText: 'Not saved' })).toBeVisible(); // and says so
  });

  test('the webhooks console loads for the active tenant', async ({ page }) => {
    await page.goto('/admin/webhooks');
    await expect(page.getByRole('heading', { name: /Outbound Webhooks & Circuit Breakers/ })).toBeVisible();
    await expect(page.getByText('Acme Corp').first()).toBeVisible();
  });
});
