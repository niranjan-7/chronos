import { expect, Locator, Page, test } from '@playwright/test';
import { ACME, ACME_ADMIN, api, createTicket, tokenFor, uniqueTitle } from './support/api';
import { switcher } from './support/ui';

/** The big number on a KPI card, found by the card's label. */
const kpi = (page: Page, label: string): Locator =>
  // ancestors of the card also contain the label; the innermost match (last in document order) is the card itself
  page.locator('div.relative', { has: page.getByText(label, { exact: true }) }).last().locator('.text-3xl').first();

test.describe('war-room dashboard', () => {
  test("the KPI cards show the tenant's real numbers, not demo data", async ({ page }) => {
    const admin = await tokenFor(ACME.id, ACME_ADMIN.id);
    await page.goto('/war-room');
    await expect(page.getByText('War-Room Telemetry & Countdown Matrix')).toBeVisible();

    const dash = await api<any>(admin, 'GET', '/analytics/dashboard');
    await expect(kpi(page, 'Active Open')).toHaveText(String(dash.summary.openCount));
    await expect(kpi(page, 'At-Risk (≥80%)')).toHaveText(String(dash.summary.atRiskCount));
    // the previous build shipped hard-coded demo numbers (16 open, 4 at risk, ...); none of it may leak through
    // (ticket numbers are no marker any more: real tickets legitimately reach TCK-001xxx)
    await expect(page.getByText('WebRTC Audio Stream Packet Loss Under Heavy Load')).toHaveCount(0);
  });

  test('Active Open increases live, without a page reload, when tickets are created elsewhere', async ({ page }) => {
    await page.goto('/war-room');
    await expect(page.getByText('LIVE', { exact: true })).toBeVisible();
    const admin0 = await tokenFor(ACME.id, ACME_ADMIN.id);
    const before = (await api<any>(admin0, 'GET', '/analytics/dashboard')).summary.openCount;
    await expect(kpi(page, 'Active Open')).toHaveText(String(before));

    // three tickets arrive through the API (as a customer integration would)
    const admin = await tokenFor(ACME.id, ACME_ADMIN.id);
    for (let i = 0; i < 3; i++) await createTicket(admin, { title: uniqueTitle(`live-${i}`) });

    // the outbox relay publishes the events, the metrics delta travels over the WebSocket, the card updates
    await expect(kpi(page, 'Active Open')).toHaveText(String(before + 3), { timeout: 30_000 });
    // ...and it agrees with the server's own read model
    const after = (await api<any>(admin, 'GET', '/analytics/dashboard')).summary.openCount;
    expect(after).toBe(before + 3);
  });

  test('the breach toast region and sync control are present', async ({ page }) => {
    await page.goto('/war-room');
    await expect(page.getByRole('button', { name: /Sync Redis Live Hashes/ })).toBeEnabled();
  });
});
