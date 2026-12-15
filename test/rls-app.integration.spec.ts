// @nestjs/schedule ships ESM that this jest setup cannot load; the relay's own timers are used instead.
jest.mock('@nestjs/schedule', () => ({
  ScheduleModule: { forRoot: () => ({ module: class ScheduleStubModule {} }) },
  Interval: () => () => undefined,
  Cron: () => () => undefined,
  Timeout: () => () => undefined,
  CronExpression: {},
}));

import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { OutboxStatus, PrismaClient } from '@prisma/client';
import { v4 as uuidv4 } from 'uuid';
import { applyRls } from '../scripts/rls-setup';

// same BigInt serialisation polyfill main.ts installs (tickets carry BigInt SLA fields)
(BigInt.prototype as any).toJSON = function () {
  const n = Number(this);
  return Number.isSafeInteger(n) ? n : this.toString();
};

/**
 * Boots the real application connected as the restricted runtime role with RLS enforcement on, and drives
 * the main flows over HTTP. Any code path that touches the database without a tenant (or explicit system)
 * context fails here, because Postgres returns no rows / rejects writes.
 */
describe('Application under Row-Level Security', () => {
  const ownerUrl = process.env.DATABASE_URL as string;
  const APP_PW = 'rls_app_password_1';
  const run = uuidv4().slice(0, 8);
  const tenantA = uuidv4();
  const tenantB = uuidv4();
  const adminA = uuidv4();
  const agentA = uuidv4();
  const adminB = uuidv4();
  const password = 'correct horse battery staple';

  let owner: PrismaClient;
  let app: INestApplication;
  let base: string;
  let AuthServiceCtor: any;
  let auth: any;

  const call = (path: string, init: { method?: string; token?: string; body?: unknown } = {}) =>
    fetch(`${base}${path}`, {
      method: init.method ?? 'GET',
      headers: { 'Content-Type': 'application/json', ...(init.token ? { Authorization: `Bearer ${init.token}` } : {}) },
      body: init.body ? JSON.stringify(init.body) : undefined,
    });
  const tokenFor = async (t: string, u: string) => (await auth.devToken(t, u)).accessToken as string;
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

  beforeAll(async () => {
    await applyRls(ownerUrl, 'chronos_app', APP_PW);
    owner = new PrismaClient({ datasources: { db: { url: ownerUrl } } });

    // fixtures are created as the owner (bypasses RLS), exactly like seeding/migrations would
    const { AuthService } = await import('../src/modules/auth/auth.service');
    AuthServiceCtor = AuthService;
    const hash = await new AuthService({ get: () => undefined } as any, {} as any).hashPassword(password);
    await owner.tenant.createMany({
      data: [
        { id: tenantA, name: `A ${run}`, slug: `rlsapp-a-${run}` },
        { id: tenantB, name: `B ${run}`, slug: `rlsapp-b-${run}` },
      ],
    });
    await owner.user.createMany({
      data: [
        { id: adminA, tenantId: tenantA, email: `admin-${run}@a.test`, name: 'Admin A', role: 'TENANT_ADMIN', passwordHash: hash },
        { id: agentA, tenantId: tenantA, email: `agent-${run}@a.test`, name: 'Agent A', role: 'AGENT', status: 'ONLINE', passwordHash: hash },
        { id: adminB, tenantId: tenantB, email: `admin-${run}@b.test`, name: 'Admin B', role: 'TENANT_ADMIN', passwordHash: hash },
      ],
    });

    const u = new URL(ownerUrl);
    u.username = 'chronos_app';
    u.password = APP_PW;
    process.env.DATABASE_URL = u.toString();
    process.env.RLS_ENABLED = 'true';
    process.env.AUTH_DEV_LOGIN = 'true';
    process.env.WEBHOOK_ALLOW_PRIVATE_NETWORKS = 'false';

    const { AppModule } = await import('../src/app.module');
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
    await app.listen(0);
    base = (await app.getUrl()).replace('[::1]', 'localhost');
    auth = app.get(AuthServiceCtor);
  });

  afterAll(async () => {
    process.env.DATABASE_URL = ownerUrl;
    delete process.env.RLS_ENABLED;
    await app?.close();
    const ids = [tenantA, tenantB];
    await owner.webhookDeliveryAttempt.deleteMany({ where: { tenantId: { in: ids } } });
    await owner.webhookEndpoint.deleteMany({ where: { tenantId: { in: ids } } });
    await owner.ticketAuditLog.deleteMany({ where: { tenantId: { in: ids } } });
    await owner.outboxEvent.deleteMany({ where: { tenantId: { in: ids } } });
    await owner.ticket.deleteMany({ where: { tenantId: { in: ids } } });
    await owner.slaPolicy.deleteMany({ where: { tenantId: { in: ids } } });
    await owner.tenant.deleteMany({ where: { id: { in: ids } } });
    await owner.$disconnect();
  });

  it('logs in by tenant slug and password', async () => {
    const res = await call('/auth/login', { method: 'POST', body: { tenantSlug: `rlsapp-a-${run}`, email: `agent-${run}@a.test`, password } });
    expect(res.status).toBe(200);
  });

  it('issues dev tokens and serves tenant-scoped reads', async () => {
    const token = await tokenFor(tenantA, adminA);
    expect((await call('/tickets', { token })).status).toBe(200);
    expect((await call('/tenants/me', { token })).status).toBe(200);
  });

  let ticketId: string;
  it('creates a ticket, and the other tenant can neither list nor read it', async () => {
    const a = await tokenFor(tenantA, adminA);
    const b = await tokenFor(tenantB, adminB);
    const created = await call('/tickets', { method: 'POST', token: a, body: { title: 'rls ticket', description: 'd', priority: 'HIGH' } });
    expect(created.status).toBe(201);
    ticketId = ((await created.json()) as { id: string }).id;

    const listB = (await (await call('/tickets', { token: b })).json()) as any;
    const itemsB = Array.isArray(listB) ? listB : listB.items;
    expect(itemsB.find((t: any) => t.id === ticketId)).toBeUndefined();
    expect((await call(`/tickets/${ticketId}`, { token: b })).status).toBe(404);
    expect((await call(`/tickets/${ticketId}`, { token: a })).status).toBe(200);
  });

  it('the outbox relay (a system job) publishes the ticket.created event', async () => {
    let status: OutboxStatus | undefined;
    for (let i = 0; i < 60 && status !== OutboxStatus.PUBLISHED; i++) {
      const row = await owner.outboxEvent.findFirst({ where: { aggregateId: ticketId, eventType: 'ticket.created' } });
      status = row?.status;
      if (status !== OutboxStatus.PUBLISHED) await sleep(250);
    }
    expect(status).toBe(OutboxStatus.PUBLISHED);
    // the relay's SLA handling wrote deadlines on the ticket
    const t = await owner.ticket.findUniqueOrThrow({ where: { id: ticketId } });
    expect(t.resolutionDueAt).not.toBeNull();
  });

  it('an agent claims the ticket and moves it through its lifecycle', async () => {
    const agent = await tokenFor(tenantA, agentA);
    const claim = await call(`/tickets/${ticketId}/claim`, { method: 'POST', token: agent, body: {} });
    expect(claim.status).toBe(200);
    const start = await call(`/tickets/${ticketId}/transition`, { method: 'POST', token: agent, body: { status: 'IN_PROGRESS' } });
    expect(start.status).toBe(200);
    const logs = (await (await call(`/tickets/${ticketId}/audit-logs`, { token: agent })).json()) as any[];
    expect(logs.length).toBeGreaterThanOrEqual(2);
  });

  it('serves the analytics dashboard (rebuild + reconcile) per tenant', async () => {
    const a = await tokenFor(tenantA, adminA);
    const b = await tokenFor(tenantB, adminB);
    const dashA = (await (await call('/analytics/dashboard', { token: a })).json()) as any;
    const dashB = (await (await call('/analytics/dashboard', { token: b })).json()) as any;
    expect(dashA.summary.totalTickets).toBe(1);
    expect(dashB.summary.totalTickets).toBe(0);
    const rec = await call('/analytics/dashboard/reconcile', { method: 'POST', token: a });
    expect(rec.status).toBe(200);
  });

  it('manages webhooks and calendars within the tenant', async () => {
    const a = await tokenFor(tenantA, adminA);
    const ep = await call('/webhooks/endpoints', { method: 'POST', token: a, body: { url: 'https://hooks.example.com/chronos' } });
    expect(ep.status).toBe(201);
    expect(((await (await call('/webhooks/endpoints', { token: a })).json()) as any[]).length).toBe(1);
    const b = await tokenFor(tenantB, adminB);
    expect(((await (await call('/webhooks/endpoints', { token: b })).json()) as any[]).length).toBe(0);
    expect((await call(`/tenants/${tenantA}/calendar`, { token: a })).status).toBe(200);
    expect((await call(`/tenants/${tenantA}/calendar`, { token: b })).status).toBe(403);
  });

  it('routes agent status through the routing module', async () => {
    const agent = await tokenFor(tenantA, agentA);
    const res = await call(`/routing/agents/${agentA}/status`, { method: 'PATCH', token: agent, body: { status: 'ONLINE' } });
    expect(res.status).toBe(200);
  });

  describe('background and system paths', () => {
    it('auto-push routing assigns a skilled agent (event listener + Redis + tenant-scoped DB)', async () => {
      const admin = await tokenFor(tenantA, adminA);
      const reg = await call(`/routing/agents/${agentA}/skills`, {
        method: 'POST',
        token: admin,
        body: { skills: [{ skill: 'billing', proficiency: 5 }], maxCapacity: 3 },
      });
      expect(reg.status).toBe(200);
      const created = await call('/tickets', {
        method: 'POST',
        token: admin,
        body: { title: 'auto', description: 'd', priority: 'URGENT', routingMode: 'AUTO_PUSH', requiredSkills: ['billing'] },
      });
      expect(created.status).toBe(201);
      const { id } = (await created.json()) as { id: string };
      let assigned: string | null = null;
      for (let i = 0; i < 60 && !assigned; i++) {
        assigned = (await owner.ticket.findUniqueOrThrow({ where: { id } })).assignedAgentId;
        if (!assigned) await sleep(250);
      }
      expect(assigned).toBe(agentA);
    });

    it('the SLA worker marks a breach for its own tenant only', async () => {
      const { SlaProcessor } = await import('../src/modules/sla/processors/sla.processor');
      const processor = app.get(SlaProcessor);
      const t = await owner.ticket.create({
        data: { tenantId: tenantA, ticketNumber: `RLSB-${run}`, title: 'b', description: 'd', status: 'IN_PROGRESS', priority: 'LOW' },
      });
      await processor.process({
        name: 'sla.breach',
        id: 'job-1',
        data: { tenantId: tenantA, ticketId: t.id, policyVersion: 1, targetDeadline: new Date().toISOString(), stage: 'BREACH' },
      } as any);
      const after = await owner.ticket.findUniqueOrThrow({ where: { id: t.id } });
      expect(after.isBreached).toBe(true);
      expect(after.priority).toBe('MEDIUM'); // escalated one level

      // the same job addressed with the wrong tenant must not touch another tenant's ticket
      const other = await owner.ticket.create({
        data: { tenantId: tenantB, ticketNumber: `RLSB2-${run}`, title: 'b', description: 'd', status: 'IN_PROGRESS', priority: 'LOW' },
      });
      await processor.process({
        name: 'sla.breach',
        id: 'job-2',
        data: { tenantId: tenantA, ticketId: other.id, policyVersion: 1, targetDeadline: new Date().toISOString(), stage: 'BREACH' },
      } as any);
      expect((await owner.ticket.findUniqueOrThrow({ where: { id: other.id } })).isBreached).toBe(false);
    });

    it('relay maintenance, load reconciler and metrics sweep work as system jobs', async () => {
      const { OutboxRelayService } = await import('../src/modules/outbox/services/outbox-relay.service');
      const { LoadReconcilerService } = await import('../src/modules/routing/services/load-reconciler.service');
      const { MetricsReconcilerService } = await import('../src/modules/analytics/services/metrics-reconciler.service');

      const relay = app.get(OutboxRelayService);
      await expect(relay.reapStuckEvents()).resolves.toEqual(expect.any(Number));
      await expect(relay.purgePublishedEvents()).resolves.toEqual(expect.any(Number));

      await expect(app.get(LoadReconcilerService).tick()).resolves.toBeUndefined();

      const sweep = await app.get(MetricsReconcilerService).sweep(60_000);
      // null means another replica holds the lock; otherwise it must have seen our tenants
      if (sweep) expect(sweep.checked).toBeGreaterThanOrEqual(2);
    });

    it('user management works as the restricted role (create, revoke, last-admin lock)', async () => {
      const admin = await tokenFor(tenantA, adminA);
      const created = await call('/users', {
        method: 'POST',
        token: admin,
        body: { email: `second-admin-${run}@a.test`, name: 'Second Admin', role: 'TENANT_ADMIN', password: 'second-admin-pass-1' },
      });
      expect(created.status).toBe(201);
      const secondId = ((await created.json()) as { id: string }).id;

      // tenant B cannot see or manage tenant A's users
      const b = await tokenFor(tenantB, adminB);
      expect((await call(`/users/${secondId}`, { token: b })).status).toBe(404);
      const listB = (await (await call('/users', { token: b })).json()) as { items: { tenantId: string }[] };
      expect(listB.items.every((u) => u.tenantId === tenantB)).toBe(true);

      // the new admin signs in, then is deactivated: the live token dies immediately
      const login2 = await call('/auth/login', {
        method: 'POST',
        body: { tenantSlug: `rlsapp-a-${run}`, email: `second-admin-${run}@a.test`, password: 'second-admin-pass-1' },
      });
      expect(login2.status).toBe(200);
      const secondToken = ((await login2.json()) as { accessToken: string }).accessToken;
      expect((await call('/users/me', { token: secondToken })).status).toBe(200);
      // adminA is not the last admin while the second exists, so this exercises the locking query under RLS
      expect((await call(`/users/${secondId}/deactivate`, { method: 'POST', token: admin })).status).toBe(200);
      expect((await call('/users/me', { token: secondToken })).status).toBe(401);

      // a platform operator cannot remove the now-last admin either
      const sysId = uuidv4();
      await owner.user.create({ data: { id: sysId, tenantId: tenantA, email: `sys2-${run}@a.test`, name: 'Sys2', role: 'SYSTEM' } });
      const sys = await tokenFor(tenantA, sysId);
      expect((await call(`/users/${adminA}/deactivate`, { method: 'POST', token: sys })).status).toBe(409);
      await owner.user.delete({ where: { id: sysId } });
    });

    it('platform tenant provisioning requires SYSTEM and works across tenants', async () => {
      const sysUser = uuidv4();
      await owner.user.create({
        data: { id: sysUser, tenantId: tenantA, email: `sys-${run}@a.test`, name: 'Sys', role: 'SYSTEM' },
      });
      const sys = await tokenFor(tenantA, sysUser);
      const slug = `rlsapp-new-${run}`;
      const created = await call('/tenants', {
        method: 'POST',
        token: sys,
        body: { name: 'New Co', slug, admin: { email: `boss-${run}@new.test`, name: 'Boss', password: 'boss-password-1234' } },
      });
      expect(created.status).toBe(201);
      // the new tenant's admin can sign in (user insert + login-by-slug both work under RLS)
      const signIn = await call('/auth/login', {
        method: 'POST',
        body: { tenantSlug: slug, email: `boss-${run}@new.test`, password: 'boss-password-1234' },
      });
      expect(signIn.status).toBe(200);
      const list = (await (await call('/tenants', { token: sys })).json()) as any[];
      expect(list.length).toBeGreaterThanOrEqual(3);
      await owner.tenant.deleteMany({ where: { slug } });
      await owner.user.delete({ where: { id: sysUser } });
    });
  });
});
