import { expect, Page, test } from '@playwright/test';
import { Queue } from 'bullmq';
import { io } from 'socket.io-client';
import {
  ACME,
  ACME_ADMIN,
  API,
  DAVID,
  SARAH,
  api,
  createTicket,
  releaseAgent,
  setAgentStatus,
  tokenFor,
  uniqueTitle,
} from './support/api';
import { myTicket, queuedTicket, switchPersona } from './support/ui';

/**
 * Regression tests for places where what the UI (or API) showed did not match what the server actually had:
 * invented SLA deadlines, a hidden 50-ticket window, a hard-coded capacity, a latency pill nothing updated,
 * double-counted live counters, and duplicate ticket numbers under concurrency.
 */

const REDIS = {
  host: '127.0.0.1',
  port: Number(process.env.E2E_REDIS_PORT ?? 6390),
  password: process.env.E2E_REDIS_PASSWORD ?? 'e2e_redis_secret',
};

/** The big number on a KPI card, found by the card's label (innermost matching card). */
const kpi = (page: Page, label: string) =>
  page.locator('div.relative', { has: page.getByText(label, { exact: true }) }).last().locator('.text-3xl').first();

test.describe('ticket numbers', () => {
  test('are unique and every request succeeds when tickets are created concurrently', async () => {
    const admin = await tokenFor(ACME.id, ACME_ADMIN.id);
    const results = await Promise.all(
      Array.from({ length: 25 }, async (_, i) => {
        const res = await fetch(`${API}/tickets`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${admin}` },
          body: JSON.stringify({ title: uniqueTitle(`concurrent-${i}`), description: 'd', priority: 'LOW' }),
        });
        return { status: res.status, body: res.ok ? ((await res.json()) as { ticketNumber: string }) : null };
      }),
    );

    expect(results.map((r) => r.status)).toEqual(Array(25).fill(201));
    const numbers = results.map((r) => r.body!.ticketNumber);
    expect(new Set(numbers).size).toBe(25);
  });
});

test.describe('workspace shows everything the agent owns, not just the newest 50 tickets', () => {
  test.afterEach(async () => {
    await releaseAgent(SARAH.id);
  });

  test("an older claimed ticket stays visible and counts against capacity after 55 newer tickets arrive", async ({ page }) => {
    await releaseAgent(SARAH.id);
    const admin = await tokenFor(ACME.id, ACME_ADMIN.id);
    const sarah = await tokenFor(ACME.id, SARAH.id);

    const mine = uniqueTitle('older-claimed');
    const { id } = await createTicket(admin, { title: mine });
    await api(sarah, 'POST', `/tickets/${id}/claim`, {});
    for (let i = 0; i < 55; i++) await createTicket(admin, { title: uniqueTitle(`newer-${i}`), priority: 'LOW' });

    await page.goto('/workspace');
    await switchPersona(page, 'Acme Corp', 'Sarah Chen');

    await expect(myTicket(page, mine)).toBeVisible();
    await expect(page.getByText('1 / 5 Slots')).toBeVisible();
  });

  test('the incoming queue still lists an old unassigned ticket behind 55 newer assigned ones', async ({ page }) => {
    const admin = await tokenFor(ACME.id, ACME_ADMIN.id);
    const sarah = await tokenFor(ACME.id, SARAH.id);
    await releaseAgent(SARAH.id);

    const waiting = uniqueTitle('old-but-waiting');
    await createTicket(admin, { title: waiting, priority: 'LOW' });
    // bury it under 55 newer tickets that are all already claimed or closed (so they are not in the queue)
    for (let i = 0; i < 55; i++) {
      const t = await createTicket(admin, { title: uniqueTitle(`buried-${i}`), priority: 'LOW' });
      await api(admin, 'POST', `/tickets/${t.id}/transition`, { status: 'ASSIGNED', assignedAgentId: DAVID.id });
      await api(admin, 'POST', `/tickets/${t.id}/transition`, { status: 'IN_PROGRESS' });
      await api(admin, 'POST', `/tickets/${t.id}/transition`, { status: 'RESOLVED' });
      await api(admin, 'POST', `/tickets/${t.id}/transition`, { status: 'CLOSED' });
    }
    void sarah;

    await page.goto('/workspace');
    await expect(queuedTicket(page, waiting)).toBeVisible();
  });
});

test.describe('SLA countdown uses the server deadline', () => {
  let original: { timezone: string; weeklySchedule: unknown } | undefined;

  test.afterEach(async () => {
    if (original) {
      const admin = await tokenFor(ACME.id, ACME_ADMIN.id);
      await api(admin, 'PUT', `/tenants/${ACME.id}/calendar`, original);
      original = undefined;
    }
    await releaseAgent(SARAH.id);
  });

  test('a ticket shows the time left until its real resolutionDueAt, not a deadline invented from its priority', async ({ page }) => {
    const admin = await tokenFor(ACME.id, ACME_ADMIN.id);
    const sarah = await tokenFor(ACME.id, SARAH.id);

    // A calendar that is open only one hour a week makes the real business-time deadline very different from
    // "created + 1 hour", which is what the UI used to assume for URGENT tickets.
    const current = await api<{ calendar: { timezone: string; weeklySchedule: unknown } }>(
      admin,
      'GET',
      `/tenants/${ACME.id}/calendar`,
    );
    original = { timezone: current.calendar.timezone, weeklySchedule: current.calendar.weeklySchedule };
    await api(admin, 'PUT', `/tenants/${ACME.id}/calendar`, {
      timezone: 'UTC',
      is24x7: false,
      weeklySchedule: { monday: [{ start: '00:00', end: '01:00' }] },
    });

    await releaseAgent(SARAH.id);
    const title = uniqueTitle('sla-deadline');
    const { id } = await createTicket(admin, { title, priority: 'URGENT' });
    await api(sarah, 'POST', `/tickets/${id}/claim`, {});
    await api(sarah, 'POST', `/tickets/${id}/transition`, { status: 'IN_PROGRESS' });

    // the outbox relay calculates the deadline shortly after creation
    let dueAt: string | null = null;
    await expect
      .poll(async () => {
        const t = await api<{ resolutionDueAt: string | null }>(admin, 'GET', `/tickets/${id}`);
        dueAt = t.resolutionDueAt;
        return dueAt;
      })
      .not.toBeNull();

    await page.goto('/war-room');
    const card = page.locator('div.rounded-xl', { hasText: title }).last();
    await expect(card).toBeVisible();
    const shown = await card.innerText();
    const m = shown.match(/(\d+)h (\d+)m (\d+)s/);
    expect(m, `a countdown in "${shown}"`).not.toBeNull();
    const shownMs = (Number(m![1]) * 3600 + Number(m![2]) * 60 + Number(m![3])) * 1000;
    const realMs = new Date(dueAt!).getTime() - Date.now();

    expect(Math.abs(shownMs - realMs)).toBeLessThan(20_000);
  });

  test('a ticket whose deadline is not known yet says so instead of inventing one', async ({ page }) => {
    const admin = await tokenFor(ACME.id, ACME_ADMIN.id);
    const sarah = await tokenFor(ACME.id, SARAH.id);
    await releaseAgent(SARAH.id);
    const title = uniqueTitle('sla-pending');
    const { id } = await createTicket(admin, { title, priority: 'HIGH' });
    await api(sarah, 'POST', `/tickets/${id}/claim`, {});

    // hold the page's ticket list back until the ticket has no deadline (simulate: the relay has not run yet)
    await page.route('**/tickets?*', async (route) => {
      const res = await route.fetch();
      const body = await res.json();
      const items = (Array.isArray(body) ? body : body.items).map((t: any) =>
        t.id === id ? { ...t, resolutionDueAt: null, targetBreachAt: null, remainingSlaMs: null } : t,
      );
      await route.fulfill({ response: res, json: Array.isArray(body) ? items : { ...body, items } });
    });
    await page.goto('/war-room');
    const card = page.locator('div.rounded-xl', { hasText: title }).last();
    await expect(card).toBeVisible();
    await expect(card.getByText('SLA pending', { exact: true })).toBeVisible();
    expect(await card.innerText()).not.toMatch(/\d+h \d+m \d+s/);
  });
});

test.describe('war-room agent capacity', () => {
  test.afterEach(async () => {
    await releaseAgent(SARAH.id);
    await releaseAgent(DAVID.id);
  });

  test('is the real used / total slots of the online agents, not a fixed "/ 25"', async ({ page }) => {
    const admin = await tokenFor(ACME.id, ACME_ADMIN.id);
    await releaseAgent(SARAH.id);
    await releaseAgent(DAVID.id);
    await setAgentStatus(SARAH.id, 'ONLINE');
    await setAgentStatus(DAVID.id, 'ONLINE');

    const agents = await api<{ items: { maxConcurrentTickets: number }[] }>(
      admin,
      'GET',
      '/users?role=AGENT&status=ONLINE&active=true&take=100',
    );
    const total = agents.items.reduce((sum, a) => sum + a.maxConcurrentTickets, 0);

    // put two tickets in progress with agents so "used" is not zero
    const sarah = await tokenFor(ACME.id, SARAH.id);
    for (let i = 0; i < 2; i++) {
      const t = await createTicket(admin, { title: uniqueTitle(`cap-${i}`) });
      await api(sarah, 'POST', `/tickets/${t.id}/claim`, {});
    }

    await page.goto('/war-room');
    await expect(kpi(page, 'Agent Capacity')).toHaveText(`2 / ${total}`);
  });
});

test.describe('live connection', () => {
  test('the server answers a latency ping, so the pill can show a real round trip', async () => {
    const admin = await tokenFor(ACME.id, ACME_ADMIN.id);
    const socket = io(`${API}/war-room`, { auth: { token: admin }, transports: ['websocket'] });
    try {
      await new Promise<void>((resolve, reject) => {
        socket.on('connect', () => resolve());
        socket.on('connect_error', reject);
      });
      const reply = await socket.timeout(2000).emitWithAck('ping');
      expect(reply).toBeDefined();
    } finally {
      socket.disconnect();
    }
  });
});

test.describe('live counters are not double counted', () => {
  test.afterEach(async () => {
    await releaseAgent(SARAH.id);
  });

  test('one SLA warning raises "At-Risk" by exactly one on screen, matching the server', async ({ page }) => {
    const admin = await tokenFor(ACME.id, ACME_ADMIN.id);
    const sarah = await tokenFor(ACME.id, SARAH.id);
    await releaseAgent(SARAH.id);

    const { id } = await createTicket(admin, { title: uniqueTitle('warn'), priority: 'HIGH' });
    await api(sarah, 'POST', `/tickets/${id}/claim`, {});
    await api(sarah, 'POST', `/tickets/${id}/transition`, { status: 'IN_PROGRESS' });

    // after the first read, stop the periodic refetch from papering over what the live events did
    let firstRead = true;
    await page.route('**/analytics/dashboard', (route) => {
      if (firstRead) {
        firstRead = false;
        return route.continue();
      }
      return route.abort();
    });
    await page.goto('/war-room');
    await expect(page.getByText('LIVE', { exact: true })).toBeVisible();
    const dashboard = () => api<any>(admin, 'GET', '/analytics/dashboard');
    const before = (await dashboard()).summary.atRiskCount;
    await expect(kpi(page, 'At-Risk (≥80%)')).toHaveText(String(before));

    const queue = new Queue('sla-monitor', { connection: REDIS });
    try {
      await queue.add('sla.warning', {
        tenantId: ACME.id,
        ticketId: id,
        policyVersion: 1,
        targetDeadline: new Date(Date.now() + 3_600_000).toISOString(),
        stage: 'WARNING',
      });
    } finally {
      await queue.close();
    }

    // the server counts it once...
    await expect.poll(async () => (await dashboard()).summary.atRiskCount, { timeout: 20_000 }).toBe(before + 1);
    // ...and so must the screen (it used to add the delta from the metrics event AND +1 for the warning event)
    await expect(kpi(page, 'At-Risk (≥80%)')).toHaveText(String(before + 1));
    await page.waitForTimeout(1500); // and it must stay there
    await expect(kpi(page, 'At-Risk (≥80%)')).toHaveText(String(before + 1));
  });
});
