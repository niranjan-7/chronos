import { expect, test } from '@playwright/test';
import { ACME, ACME_ADMIN, API, STARK, STARK_ADMIN, createTicket, jwtPayload, tokenFor, uniqueTitle } from './support/api';
import { queuedTicket, switchPersona, switcher } from './support/ui';

test.describe('multi-tenant context switcher', () => {
  test('signs in as the default persona and connects to the live feed', async ({ page }) => {
    await page.goto('/war-room');
    await expect(switcher(page, 'Acme Corp', 'Alex')).toBeVisible();
    await expect(page.getByRole('banner').getByText('LIVE', { exact: true })).toBeVisible(); // authenticated Socket.IO handshake
  });

  test('every API call carries a server-issued token for the active tenant, and switching changes it', async ({ page }) => {
    const calls: { tenantHeader?: string; tokenTenant?: string; tokenUser?: string }[] = [];
    page.on('request', (req) => {
      if (!req.url().startsWith(API) || !req.url().includes('/analytics/dashboard')) return;
      const payload = jwtPayload(req.headers()['authorization']);
      calls.push({ tenantHeader: req.headers()['x-tenant-id'], tokenTenant: payload?.tenantId, tokenUser: payload?.sub });
    });

    await page.goto('/war-room');
    await expect(switcher(page, 'Acme Corp', 'Alex')).toBeVisible();
    await expect.poll(() => calls.some((c) => c.tokenTenant === ACME.id && c.tokenUser === ACME_ADMIN.id)).toBe(true);

    await switchPersona(page, 'Stark Industries', 'Tony Stark');
    await expect
      .poll(() => calls.some((c) => c.tokenTenant === STARK.id && c.tokenUser === STARK_ADMIN.id && c.tenantHeader === STARK.id))
      .toBe(true);
    // the header and the token always agree: no request ever mixes one tenant's token with another's header
    expect(calls.every((c) => !c.tenantHeader || !c.tokenTenant || c.tenantHeader === c.tokenTenant)).toBe(true);
    await expect(page.getByText('Stark Industries').first()).toBeVisible();
  });

  test("one tenant's tickets never appear after switching to another tenant, and return when switching back", async ({ page }) => {
    const title = uniqueTitle('isolation');
    const acmeToken = await tokenFor(ACME.id, ACME_ADMIN.id);
    await createTicket(acmeToken, { title, priority: 'HIGH' });

    await page.goto('/workspace');
    await expect(queuedTicket(page, title)).toBeVisible();

    // wait until the page has actually loaded Stark's tickets (a response made with Stark's tenant), then look
    const starkTickets = page.waitForResponse(
      (r) => r.url().startsWith(`${API}/tickets`) && r.request().headers()['x-tenant-id'] === STARK.id,
    );
    await switchPersona(page, 'Stark Industries', 'Tony Stark');
    expect((await starkTickets).status()).toBe(200);
    await expect(page.getByText('No unassigned tickets in queue pool.')).toBeVisible();
    await expect(page.getByText(title)).toHaveCount(0);

    await switchPersona(page, 'Acme Corp', 'Alex Rivera');
    await expect(queuedTicket(page, title)).toBeVisible();
  });

  test('a token for one tenant is refused by the API for another', async () => {
    const acmeToken = await tokenFor(ACME.id, ACME_ADMIN.id);
    const res = await fetch(`${API}/tickets`, { headers: { Authorization: `Bearer ${acmeToken}`, 'x-tenant-id': STARK.id } });
    expect(res.status).toBe(403);
  });
});
