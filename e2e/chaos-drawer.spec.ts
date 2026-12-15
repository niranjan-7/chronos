import { expect, Page, test } from '@playwright/test';
import {
  ACME,
  ACME_ADMIN,
  API,
  DAVID,
  SARAH,
  api,
  createTicket,
  deleteAllWebhookEndpoints,
  releaseAgent,
  tokenFor,
  uniqueTitle,
} from './support/api';
import { switchPersona } from './support/ui';

/**
 * The Load & Chaos Simulator used to invent its own results when a request failed (fake "sim-mock" tickets,
 * fake CLAIMED slots, a fake OPEN circuit). These tests check that every figure it shows matches the real
 * system, and that failures are reported as failures.
 */

const openDrawer = async (page: Page, tab: '20 Burst' | '50 Claims' | 'Circuit Trip') => {
  await page.getByRole('button', { name: /Load & Chaos Simulator/ }).click();
  await page.getByRole('button', { name: tab, exact: true }).click();
};
const slots = (page: Page) => page.locator('div[title^="Slot #"]');

const burstTitles = async (token: string) =>
  (await api<{ items: { title: string }[] }>(token, 'GET', '/tickets?take=100')).items.filter((t) =>
    t.title.startsWith('Burst Incident'),
  ).length;

test.describe('chaos drawer: 20-ticket burst', () => {
  test('creates 20 real tickets, all listed and stored', async ({ page }) => {
    const admin = await tokenFor(ACME.id, ACME_ADMIN.id);
    const before = await burstTitles(admin);

    await page.goto('/war-room');
    await openDrawer(page, '20 Burst');
    await page.getByRole('button', { name: 'Simulate 20 Ticket Burst' }).click();

    await expect(page.getByText('20 / 20 Dispatched')).toBeVisible();
    await expect.poll(() => burstTitles(admin)).toBe(before + 20); // the database agrees with the screen
  });

  test('a failed burst reports the failure and invents no tickets', async ({ page }) => {
    await page.goto('/war-room');
    await openDrawer(page, '20 Burst');
    await page.route('**/tickets/simulate/burst', (route) =>
      route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ message: 'Chaos disabled' }) }),
    );
    await page.getByRole('button', { name: 'Simulate 20 Ticket Burst' }).click();

    await expect(page.getByRole('alert').filter({ hasText: 'Chaos disabled' })).toBeVisible();
    await expect(page.getByText(/Dispatched/)).toHaveCount(0);
  });

  test('an agent is refused by the server', async ({ page }) => {
    await page.goto('/war-room');
    await switchPersona(page, 'Acme Corp', 'Sarah Chen');
    await openDrawer(page, '20 Burst');
    await page.getByRole('button', { name: 'Simulate 20 Ticket Burst' }).click();
    await expect(page.getByRole('alert').filter({ hasText: /role|forbidden|supervisor/i })).toBeVisible();
    await expect(page.getByText(/Dispatched/)).toHaveCount(0);
  });
});

test.describe('chaos drawer: 50 concurrent claims', () => {
  test.afterEach(async () => {
    await releaseAgent(SARAH.id);
    await releaseAgent(DAVID.id);
  });

  const assignedToAgents = async (token: string) => {
    let total = 0;
    for (const id of [SARAH.id, DAVID.id]) {
      total += (await api<{ total: number }>(token, 'GET', `/tickets?assignedAgentId=${id}`)).total;
    }
    return total;
  };

  test('the claims it reports are exactly the claims in the database, with no ticket won twice', async ({ page }) => {
    const admin = await tokenFor(ACME.id, ACME_ADMIN.id);
    for (let i = 0; i < 12; i++) await createTicket(admin, { title: uniqueTitle(`race-${i}`) });
    const before = await assignedToAgents(admin);

    await page.goto('/war-room');
    await openDrawer(page, '50 Claims');
    await page.getByRole('button', { name: /Test SKIP LOCKED Race Condition/ }).click();

    await expect(page.getByText(/Racing 2 real agents of Acme Corp/)).toBeVisible();
    await expect(slots(page)).toHaveCount(50);
    await expect(page.getByText('0 (no ticket claimed twice)')).toBeVisible();

    // agents have a concurrency limit, so only some of the 50 can win; the UI total must equal the DB delta
    const shown = Number((await page.getByText(/^\d+ tickets$/).innerText()).split(' ')[0]);
    expect(shown).toBeGreaterThan(0);
    expect(shown).toBeLessThanOrEqual(12);
    expect(await assignedToAgents(admin)).toBe(before + shown);
  });

  test('failed requests are shown as failures: no invented claims', async ({ page }) => {
    await page.goto('/war-room');
    await openDrawer(page, '50 Claims');
    await page.route('**/tickets/claim-next', (route) =>
      route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ message: 'Queue unavailable' }) }),
    );
    await page.getByRole('button', { name: /Test SKIP LOCKED Race Condition/ }).click();

    await expect(page.getByText('FAILED REQUESTS:')).toBeVisible();
    await expect(page.getByText('0 tickets', { exact: true })).toBeVisible();
    await expect(slots(page)).toHaveCount(50);
    await expect(page.locator('div[title^="Slot #"][title*="ERROR"]')).toHaveCount(50);
    await expect(page.locator('div[title^="Slot #"][title*="CLAIMED"]')).toHaveCount(0);
  });

  test("as an agent it claims only for the signed-in agent, never as someone else", async ({ page }) => {
    const admin = await tokenFor(ACME.id, ACME_ADMIN.id);
    for (let i = 0; i < 8; i++) await createTicket(admin, { title: uniqueTitle(`solo-${i}`) });
    const davidBefore = (await api<{ total: number }>(admin, 'GET', `/tickets?assignedAgentId=${DAVID.id}`)).total;

    await page.goto('/war-room');
    await switchPersona(page, 'Acme Corp', 'Sarah Chen');
    await openDrawer(page, '50 Claims');
    await page.getByRole('button', { name: /Test SKIP LOCKED Race Condition/ }).click();

    await expect(page.getByText(/Claiming as Sarah Chen.*only/)).toBeVisible();
    await expect(page.getByText('0 (no ticket claimed twice)')).toBeVisible();
    expect((await api<{ total: number }>(admin, 'GET', `/tickets?assignedAgentId=${DAVID.id}`)).total).toBe(davidBefore);
  });
});

test.describe('chaos drawer: circuit breaker', () => {
  test.beforeEach(deleteAllWebhookEndpoints);
  test.afterEach(deleteAllWebhookEndpoints);

  const circuitOf = async (id: string) => {
    const admin = await tokenFor(ACME.id, ACME_ADMIN.id);
    return (await api<any[]>(admin, 'GET', '/webhooks/endpoints')).find((e) => e.id === id).liveCircuit.state;
  };

  test('with no endpoint it says so instead of pretending to trip a made-up one', async ({ page }) => {
    await page.goto('/war-room');
    await openDrawer(page, 'Circuit Trip');
    await expect(page.getByText(/No webhook endpoint is registered/)).toBeVisible();
    await expect(page.getByText('UNKNOWN')).toBeVisible();
    await expect(page.getByRole('button', { name: /Trip Circuit \(10 Errors\)/ })).toBeDisabled();
  });

  test('trips a real endpoint and shows the state read back from Redis, then resets it', async ({ page }) => {
    const admin = await tokenFor(ACME.id, ACME_ADMIN.id);
    const ep = await api<{ id: string }>(admin, 'POST', '/webhooks/endpoints', { url: 'https://hooks.example.com/chaos' });

    await page.goto('/war-room');
    await openDrawer(page, 'Circuit Trip');
    await expect(page.getByText('CLOSED (Healthy)')).toBeVisible();

    await page.getByRole('button', { name: /Trip Circuit \(10 Errors\)/ }).click();
    await expect(page.getByText(/OPEN \(\d+s Cooldown\)/)).toBeVisible();
    await expect(page.getByText(/Circuit state read back from Redis: OPEN/)).toBeVisible();
    expect(await circuitOf(ep.id)).toBe('OPEN');

    await page.getByRole('button', { name: /Reset to CLOSED/ }).click();
    await expect(page.getByText('CLOSED (Healthy)')).toBeVisible();
    expect(await circuitOf(ep.id)).toBe('CLOSED');
  });

  test('a failed trip is reported and the circuit shown stays what Redis says', async ({ page }) => {
    const admin = await tokenFor(ACME.id, ACME_ADMIN.id);
    const ep = await api<{ id: string }>(admin, 'POST', '/webhooks/endpoints', { url: 'https://hooks.example.com/chaos-fail' });

    await page.goto('/war-room');
    await openDrawer(page, 'Circuit Trip');
    await expect(page.getByText('CLOSED (Healthy)')).toBeVisible();
    await page.route('**/circuit/simulate-failures', (route) =>
      route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ message: 'Redis unavailable' }) }),
    );
    await page.getByRole('button', { name: /Trip Circuit \(10 Errors\)/ }).click();

    await expect(page.getByText(/Failed: Redis unavailable/)).toBeVisible();
    await expect(page.getByText('CLOSED (Healthy)')).toBeVisible();
    await expect(page.getByText(/OPEN \(/)).toHaveCount(0);
    expect(await circuitOf(ep.id)).toBe('CLOSED');
  });

  test('an agent is told administrator access is needed', async ({ page }) => {
    await page.goto('/war-room');
    await switchPersona(page, 'Acme Corp', 'Sarah Chen');
    await openDrawer(page, 'Circuit Trip');
    await expect(page.getByRole('alert').filter({ hasText: /tenant administrator/i })).toBeVisible();
  });
});

test.describe('sidebar engine status', () => {
  test('shows the API\'s real health', async ({ page }) => {
    const res = await fetch(`${API}/health`);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ status: 'UP', services: { database: 'HEALTHY', redis: 'HEALTHY' } });

    await page.goto('/war-room');
    await expect(page.getByTestId('engine-health')).toHaveText('Healthy');
  });

  const answer = (status: number, body: object) => async (page: Page) =>
    page.route('**/health', (route) =>
      route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) }),
    );

  test('reports a degraded engine when Redis is down', async ({ page }) => {
    await answer(200, { status: 'DEGRADED', services: { database: 'HEALTHY', redis: 'DOWN' } })(page);
    await page.goto('/war-room');
    await expect(page.getByTestId('engine-health')).toHaveText('Degraded (Redis down)');
  });

  test('reports the engine down when the database is unreachable (HTTP 503)', async ({ page }) => {
    await answer(503, { status: 'DOWN', services: { database: 'DOWN', redis: 'HEALTHY' } })(page);
    await page.goto('/war-room');
    await expect(page.getByTestId('engine-health')).toHaveText('Down (database)');
  });

  test('reports the API unreachable when it does not answer at all', async ({ page }) => {
    await page.route('**/health', (route) => route.abort());
    await page.goto('/war-room');
    await expect(page.getByTestId('engine-health')).toHaveText('Unreachable');
  });
});
