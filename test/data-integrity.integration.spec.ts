// @nestjs/schedule ships ESM that this jest setup cannot load; timers are irrelevant here.
jest.mock('@nestjs/schedule', () => ({
  ScheduleModule: { forRoot: () => ({ module: class ScheduleStubModule {} }) },
  Interval: () => () => undefined,
  Cron: () => () => undefined,
  Timeout: () => () => undefined,
  CronExpression: {},
}));

import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { PrismaClient } from '@prisma/client';
import { v4 as uuidv4 } from 'uuid';
import { AppModule } from '../src/app.module';

// same BigInt serialisation polyfill main.ts installs (tickets carry BigInt SLA fields)
(BigInt.prototype as any).toJSON = function () {
  const n = Number(this);
  return Number.isSafeInteger(n) ? n : this.toString();
};

describe('Ticket numbers, list filters and agent capacity (HTTP)', () => {
  const run = uuidv4().slice(0, 8);
  const tenant = uuidv4();
  const legacyTenant = uuidv4();
  const ids = { admin: uuidv4(), legacyAdmin: uuidv4(), onlineA: uuidv4(), onlineB: uuidv4(), offline: uuidv4(), inactive: uuidv4() };

  let owner: PrismaClient;
  let app: INestApplication;
  let base: string;
  let auth: any;

  const call = (path: string, init: { method?: string; token?: string; body?: unknown } = {}) =>
    fetch(`${base}${path}`, {
      method: init.method ?? 'GET',
      headers: { 'Content-Type': 'application/json', ...(init.token ? { Authorization: `Bearer ${init.token}` } : {}) },
      body: init.body ? JSON.stringify(init.body) : undefined,
    });
  const tokenFor = async (t: string, u: string) => (await auth.devToken(t, u)).accessToken as string;
  const createVia = (token: string, title: string) =>
    call('/tickets', { method: 'POST', token, body: { title, description: 'd', priority: 'LOW' } });
  const seedTicket = (tenantId: string, ticketNumber: string, extra: Record<string, unknown> = {}) =>
    owner.ticket.create({ data: { tenantId, ticketNumber, title: ticketNumber, description: 'd', ...extra } });

  beforeAll(async () => {
    owner = new PrismaClient();
    await owner.tenant.createMany({
      data: [
        { id: tenant, name: `DI ${run}`, slug: `di-${run}` },
        { id: legacyTenant, name: `DI legacy ${run}`, slug: `di-legacy-${run}` },
      ],
    });
    const u = (id: string, tenantId: string, name: string, role: any, extra: Record<string, unknown> = {}) => ({
      id, tenantId, email: `${name}-${run}@di.test`, name, role, ...extra,
    });
    await owner.user.createMany({
      data: [
        u(ids.admin, tenant, 'admin', 'TENANT_ADMIN'),
        u(ids.legacyAdmin, legacyTenant, 'ladmin', 'TENANT_ADMIN'),
        u(ids.onlineA, tenant, 'onlinea', 'AGENT', { status: 'ONLINE', maxConcurrentTickets: 3 }),
        u(ids.onlineB, tenant, 'onlineb', 'AGENT', { status: 'ONLINE', maxConcurrentTickets: 2 }),
        u(ids.offline, tenant, 'offline', 'AGENT', { status: 'OFFLINE', maxConcurrentTickets: 5 }),
        u(ids.inactive, tenant, 'inactive', 'AGENT', { status: 'ONLINE', maxConcurrentTickets: 7, isActive: false }),
      ],
    });

    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
    await app.listen(0);
    base = (await app.getUrl()).replace('[::1]', 'localhost');
    const { AuthService } = await import('../src/modules/auth/auth.service');
    auth = app.get(AuthService);
  });

  afterAll(async () => {
    await app?.close();
    for (const t of [tenant, legacyTenant]) {
      await owner.ticketAuditLog.deleteMany({ where: { tenantId: t } });
      await owner.outboxEvent.deleteMany({ where: { tenantId: t } });
      await owner.ticket.deleteMany({ where: { tenantId: t } });
    }
    await owner.tenant.deleteMany({ where: { id: { in: [tenant, legacyTenant] } } });
    await owner.$disconnect();
  });

  describe('ticket numbers', () => {
    it('30 simultaneous creations all succeed with distinct, gap-free numbers', async () => {
      const admin = await tokenFor(tenant, ids.admin);
      const responses = await Promise.all(Array.from({ length: 30 }, (_, i) => createVia(admin, `concurrent ${i}`)));

      expect(responses.map((r) => r.status)).toEqual(Array(30).fill(201));
      const numbers = (await Promise.all(responses.map((r) => r.json()))).map((t: any) => t.ticketNumber as string);
      expect(new Set(numbers).size).toBe(30);
      const sequence = numbers.map((n) => Number(n.slice(4))).sort((a, b) => a - b);
      expect(sequence).toEqual(Array.from({ length: 30 }, (_, i) => i + 1)); // 1..30, nothing skipped
      expect(numbers[0]).toMatch(/^TCK-\d{6}$/);
    });

    it('keeps counting after the last created number (deleting tickets never reuses one)', async () => {
      const admin = await tokenFor(tenant, ids.admin);
      const last = await owner.ticket.findFirstOrThrow({ where: { tenantId: tenant, ticketNumber: 'TCK-000030' } });
      await owner.ticketAuditLog.deleteMany({ where: { ticketId: last.id } });
      await owner.outboxEvent.deleteMany({ where: { aggregateId: last.id } });
      await owner.ticket.delete({ where: { id: last.id } });

      const res = await createVia(admin, 'after delete');
      expect(((await res.json()) as any).ticketNumber).toBe('TCK-000031'); // counting rows would have said 000030 again
    });

    it('continues from the highest existing TCK- number of a tenant that predates the counter', async () => {
      await seedTicket(legacyTenant, 'TCK-000040');
      await seedTicket(legacyTenant, 'LEGACY-9999'); // other formats are ignored
      await seedTicket(legacyTenant, 'TCK-99999999999'); // too long to be one of ours: ignored, no integer overflow
      const admin = await tokenFor(legacyTenant, ids.legacyAdmin);

      const first = await createVia(admin, 'legacy 1');
      const second = await createVia(admin, 'legacy 2');
      expect([((await first.json()) as any).ticketNumber, ((await second.json()) as any).ticketNumber]).toEqual([
        'TCK-000041',
        'TCK-000042',
      ]);
    });

    it('numbers are per tenant', async () => {
      const admin = await tokenFor(tenant, ids.admin);
      const res = await createVia(admin, 'tenant A again');
      expect(((await res.json()) as any).ticketNumber).toBe('TCK-000032'); // not affected by the other tenant's 000041+
    });
  });

  describe('ticket list filters', () => {
    beforeAll(async () => {
      await seedTicket(tenant, 'TCK-LIST-1', { status: 'OPEN' });
      await seedTicket(tenant, 'TCK-LIST-2', { status: 'ASSIGNED', assignedAgentId: ids.onlineA });
      await seedTicket(tenant, 'TCK-LIST-3', { status: 'ON_HOLD', assignedAgentId: ids.onlineA });
      await seedTicket(tenant, 'TCK-LIST-4', { status: 'RESOLVED', assignedAgentId: ids.onlineA });
      await seedTicket(tenant, 'TCK-LIST-5', { status: 'CLOSED', assignedAgentId: ids.onlineA });
    });

    const listed = async (query: string) => {
      const admin = await tokenFor(tenant, ids.admin);
      const res = await call(`/tickets?${query}`, { token: admin });
      expect(res.status).toBe(200);
      return (await res.json()) as { items: { ticketNumber: string; status: string; assignedAgentId: string | null }[]; total: number };
    };

    it('active=true returns only tickets still being worked', async () => {
      const { items } = await listed('active=true&take=200');
      expect(items.every((t) => ['OPEN', 'ASSIGNED', 'IN_PROGRESS', 'ON_HOLD'].includes(t.status))).toBe(true);
      expect(items.map((t) => t.ticketNumber)).toEqual(expect.arrayContaining(['TCK-LIST-1', 'TCK-LIST-2', 'TCK-LIST-3']));
      expect(items.map((t) => t.ticketNumber)).not.toContain('TCK-LIST-4');
      expect(items.map((t) => t.ticketNumber)).not.toContain('TCK-LIST-5');
    });

    it('assignedAgentId + active finds an agent\'s older tickets no matter how many newer tickets exist', async () => {
      const { items } = await listed(`assignedAgentId=${ids.onlineA}&active=true&take=100`);
      expect(items.map((t) => t.ticketNumber).sort()).toEqual(['TCK-LIST-2', 'TCK-LIST-3']);
    });

    it('status=OPEN&unassigned=true is the queue', async () => {
      const { items } = await listed('status=OPEN&unassigned=true&take=200');
      expect(items.length).toBeGreaterThan(0);
      expect(items.every((t) => t.status === 'OPEN' && t.assignedAgentId === null)).toBe(true);
      expect(items.map((t) => t.ticketNumber)).toContain('TCK-LIST-1');
    });

    it('paging is bounded: oversized take is capped at 200, nonsense is ignored', async () => {
      expect((await listed('take=100000')).items.length).toBeLessThanOrEqual(200);
      expect((await listed('take=abc&skip=-5')).items.length).toBeLessThanOrEqual(50); // the default page
      expect((await listed('take=2')).items).toHaveLength(2);
    });
  });

  describe('GET /analytics/capacity', () => {
    it('counts only active ONLINE agents, and only tickets that hold a slot (ASSIGNED / IN_PROGRESS)', async () => {
      await seedTicket(tenant, 'TCK-CAP-1', { status: 'IN_PROGRESS', assignedAgentId: ids.onlineB });
      // for onlineA the earlier fixtures hold: ASSIGNED (counts), ON_HOLD (frees the slot), RESOLVED/CLOSED (done)
      await seedTicket(tenant, 'TCK-CAP-2', { status: 'ASSIGNED', assignedAgentId: ids.offline }); // offline agent: excluded

      const admin = await tokenFor(tenant, ids.admin);
      const res = await call('/analytics/capacity', { token: admin });
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({
        tenantId: tenant,
        onlineAgents: 2, // onlineA + onlineB; the OFFLINE and the deactivated agent do not count
        totalSlots: 5, // 3 + 2 (not 5 + 7)
        usedSlots: 2, // onlineA's ASSIGNED + onlineB's IN_PROGRESS
      });
    });

    it('is tenant scoped and open to any signed-in user (it is an aggregate)', async () => {
      const legacy = await tokenFor(legacyTenant, ids.legacyAdmin);
      const res = await call('/analytics/capacity', { token: legacy });
      expect(await res.json()).toMatchObject({ tenantId: legacyTenant, onlineAgents: 0, totalSlots: 0, usedSlots: 0 });
      expect((await call('/analytics/capacity')).status).toBe(401);
    });
  });
});
