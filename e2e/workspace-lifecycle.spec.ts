import { expect, test } from '@playwright/test';
import { ACME, ACME_ADMIN, DAVID, SARAH, api, createTicket, getTicket, releaseAgent, tokenFor, uniqueTitle } from './support/api';
import { myTicket, queuedTicket, switchPersona } from './support/ui';

test.describe('agent workspace: claiming and the ticket state machine', () => {
  // agents have a concurrency limit: never leak assigned tickets (and thus disabled Claim buttons) into the next test
  test.afterEach(async () => {
    await releaseAgent(SARAH.id);
    await releaseAgent(DAVID.id);
  });

  test('shows only real tickets: none of the old hard-coded demo tickets', async ({ page }) => {
    const title = uniqueTitle('real-data');
    const admin = await tokenFor(ACME.id, ACME_ADMIN.id);
    await createTicket(admin, { title });

    await page.goto('/workspace');
    await expect(queuedTicket(page, title)).toBeVisible(); // real data arrived
    for (const demo of ['WebRTC Audio Stream Packet Loss Under Heavy Load']) {
      await expect(page.getByText(demo)).toHaveCount(0);
    }
    // the capacity meter reflects the signed-in admin's real load (admins own no tickets in the seed)
    const me = await api<{ maxConcurrentTickets: number }>(admin, 'GET', '/users/me');
    await expect(page.getByText(new RegExp(`0 / ${me.maxConcurrentTickets} Slots`))).toBeVisible();
  });

  test('claims a queued ticket and walks it through its whole lifecycle in the drawer', async ({ page }) => {
    const title = uniqueTitle('lifecycle');
    const admin = await tokenFor(ACME.id, ACME_ADMIN.id);
    const sarah = await tokenFor(ACME.id, SARAH.id);
    const { id } = await createTicket(admin, { title, priority: 'HIGH' });
    const status = async () => (await getTicket(sarah, id)).status;

    await page.goto('/workspace');
    await switchPersona(page, 'Acme Corp', 'Sarah Chen');

    // --- claim from the incoming queue: the ticket moves to "my" queue and is assigned to Sarah in the database
    await queuedTicket(page, title).getByRole('button', { name: 'Claim', exact: true }).click();
    await expect(myTicket(page, title)).toBeVisible();
    await expect.poll(async () => (await getTicket(sarah, id)).assignedAgentId).toBe(SARAH.id);
    await expect.poll(status).toBe('ASSIGNED');

    // --- open the lifecycle drawer; steps that are illegal from ASSIGNED are disabled and say why
    await myTicket(page, title).click();
    await expect(page.getByRole('heading', { name: title, level: 3 })).toBeVisible(); // the drawer title
    const start = page.getByRole('button', { name: 'Start Progress' });
    const hold = page.getByRole('button', { name: /Freeze \(ON_HOLD\)/ });
    const resume = page.getByRole('button', { name: 'Resume Progress' });
    const resolve = page.getByRole('button', { name: 'Resolve Ticket' });
    await expect(start).toBeEnabled();
    for (const blocked of [hold, resume, resolve]) await expect(blocked).toBeDisabled();
    await expect(resolve).toHaveAttribute('title', /must transition to IN_PROGRESS/);

    // --- ASSIGNED -> IN_PROGRESS
    await start.click();
    await expect.poll(status).toBe('IN_PROGRESS');
    await expect(hold).toBeEnabled();
    await expect(resolve).toBeEnabled();
    await expect(start).toBeDisabled();

    // --- IN_PROGRESS -> ON_HOLD (freezes the SLA)
    await hold.click();
    await expect.poll(status).toBe('ON_HOLD');
    await expect(resume).toBeEnabled();
    await expect(resolve).toBeDisabled();

    // --- ON_HOLD -> IN_PROGRESS -> RESOLVED
    await resume.click();
    await expect.poll(status).toBe('IN_PROGRESS');
    await resolve.click();
    await expect.poll(status).toBe('RESOLVED');

    // --- RESOLVED -> CLOSED is the only way forward, and CLOSED is terminal
    await page.getByRole('button', { name: 'Close Ticket Permanently' }).click();
    await expect.poll(status).toBe('CLOSED');

    // --- every step was recorded in the immutable audit trail, in order
    const logs = await api<{ changes: any; action: string }[]>(sarah, 'GET', `/tickets/${id}/audit-logs`);
    const transitions = logs
      .map((l) => (typeof l.changes?.status === 'string' ? l.changes.status : l.changes?.status?.to))
      .filter(Boolean)
      .reverse(); // the API returns newest first
    expect(transitions).toEqual(['OPEN', 'ASSIGNED', 'IN_PROGRESS', 'ON_HOLD', 'IN_PROGRESS', 'RESOLVED', 'CLOSED']);
  });

  test('the drawer shows the ticket\'s real audit trail, not placeholder data', async ({ page }) => {
    const title = uniqueTitle('audit');
    const admin = await tokenFor(ACME.id, ACME_ADMIN.id);
    const sarah = await tokenFor(ACME.id, SARAH.id);
    const { id } = await createTicket(admin, { title });

    await page.goto('/workspace');
    await switchPersona(page, 'Acme Corp', 'Sarah Chen');
    await queuedTicket(page, title).getByRole('button', { name: 'Claim', exact: true }).click();
    await myTicket(page, title).click();
    await page.getByRole('button', { name: 'Start Progress' }).click();
    await expect.poll(async () => (await getTicket(sarah, id)).status).toBe('IN_PROGRESS');

    // the reason we sent for the transition must appear, and nothing invented by the UI
    await expect(page.getByText('Agent started active troubleshooting')).toBeVisible();
    await expect(page.getByText('Auto push-routed to agent with matching skill proficiency (voice_webrtc)')).toHaveCount(0);
    await expect(page.getByText('Ticket created via transactional outbox dual-write transaction')).toHaveCount(0);
  });

  test('"Claim Next" assigns the highest-priority eligible ticket to the signed-in agent', async ({ page }) => {
    const title = uniqueTitle('claim-next');
    const admin = await tokenFor(ACME.id, ACME_ADMIN.id);
    const sarah = await tokenFor(ACME.id, SARAH.id);
    await createTicket(admin, { title, priority: 'URGENT' });
    const owned = async () => (await api<{ total: number }>(sarah, 'GET', `/tickets?assignedAgentId=${SARAH.id}`)).total;
    const before = await owned();

    await page.goto('/workspace');
    await switchPersona(page, 'Acme Corp', 'Sarah Chen');
    await page.getByRole('button', { name: /Claim Next High-Priority Ticket/ }).click();

    // the claimed ticket opens in the drawer and Sarah now owns one more ticket
    await expect(page.getByRole('button', { name: 'Start Progress' })).toBeVisible();
    await expect.poll(owned).toBe(before + 1);
  });

  test('two agents racing for one ticket: exactly one wins and the assignment is recorded once', async ({ browser }) => {
    const title = uniqueTitle('race');
    const admin = await tokenFor(ACME.id, ACME_ADMIN.id);
    const { id } = await createTicket(admin, { title });

    const open = async (persona: string) => {
      const ctx = await browser.newContext();
      const page = await ctx.newPage();
      page.on('dialog', (d) => d.dismiss()); // the losing agent may get an alert
      await page.goto('/workspace');
      await switchPersona(page, 'Acme Corp', persona);
      await expect(queuedTicket(page, title)).toBeVisible();
      return page;
    };
    const sarahPage = await open('Sarah Chen');
    const davidPage = await open('David Kim');

    // both agents click "Claim" for the same ticket at the same moment
    await Promise.all([
      queuedTicket(sarahPage, title).getByRole('button', { name: 'Claim', exact: true }).click(),
      queuedTicket(davidPage, title).getByRole('button', { name: 'Claim', exact: true }).click(),
    ]);

    await expect.poll(async () => (await getTicket(admin, id)).status).toBe('ASSIGNED');
    const owner = (await getTicket(admin, id)).assignedAgentId;
    expect([SARAH.id, DAVID.id]).toContain(owner);

    // the state machine allows OPEN -> ASSIGNED only once, so the loser cannot have produced a second assignment
    const logs = await api<{ changes: any }[]>(admin, 'GET', `/tickets/${id}/audit-logs`);
    const assignments = logs.filter((l) => l.changes?.status?.to === 'ASSIGNED');
    expect(assignments).toHaveLength(1);

    // and the winner's screen shows the ticket as theirs
    const winnerPage = owner === SARAH.id ? sarahPage : davidPage;
    await expect(myTicket(winnerPage, title)).toBeVisible();

    await sarahPage.context().close();
    await davidPage.context().close();
  });
});
