// @nestjs/schedule ships ESM that this jest setup cannot load; timers are irrelevant to auth behaviour.
jest.mock('@nestjs/schedule', () => ({
  ScheduleModule: { forRoot: () => ({ module: class ScheduleStubModule {} }) },
  Interval: () => () => undefined,
  Cron: () => () => undefined,
  Timeout: () => () => undefined,
  CronExpression: {},
}));

import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { v4 as uuidv4 } from 'uuid';
import { AppModule } from '../src/app.module';
import { PrismaService } from '../src/common/database/prisma.service';
import { AuthService } from '../src/modules/auth/auth.service';

describe('Auth hardening (HTTP, real guards)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let auth: AuthService;
  let base: string;

  const run = uuidv4().slice(0, 8);
  const tenantA = uuidv4();
  const tenantB = uuidv4();
  const adminA = uuidv4();
  const agentA = uuidv4();
  const agent2A = uuidv4();
  const password = 'correct horse battery staple';

  const call = (path: string, init: { method?: string; token?: string; headers?: Record<string, string>; body?: unknown } = {}) =>
    fetch(`${base}${path}`, {
      method: init.method ?? 'GET',
      headers: {
        'Content-Type': 'application/json',
        ...(init.token ? { Authorization: `Bearer ${init.token}` } : {}),
        ...init.headers,
      },
      body: init.body ? JSON.stringify(init.body) : undefined,
    });

  const tokenFor = async (tenantId: string, userId: string) =>
    (await auth.devToken(tenantId, userId)).accessToken;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
    await app.listen(0);
    base = (await app.getUrl()).replace('[::1]', 'localhost');
    prisma = app.get(PrismaService);
    auth = app.get(AuthService);

    const passwordHash = await auth.hashPassword(password);
    await prisma.tenant.create({ data: { id: tenantA, name: `A ${run}`, slug: `auth-a-${run}` } });
    await prisma.tenant.create({ data: { id: tenantB, name: `B ${run}`, slug: `auth-b-${run}` } });
    await prisma.user.createMany({
      data: [
        { id: adminA, tenantId: tenantA, email: `admin-${run}@a.test`, name: 'Admin', role: 'TENANT_ADMIN', passwordHash },
        { id: agentA, tenantId: tenantA, email: `agent-${run}@a.test`, name: 'Agent', role: 'AGENT', passwordHash },
        { id: agent2A, tenantId: tenantA, email: `agent2-${run}@a.test`, name: 'Agent2', role: 'AGENT', passwordHash },
      ],
    });
  });

  afterAll(async () => {
    await prisma.ticketAuditLog.deleteMany({ where: { tenantId: { in: [tenantA, tenantB] } } });
    await prisma.outboxEvent.deleteMany({ where: { tenantId: { in: [tenantA, tenantB] } } });
    await prisma.ticket.deleteMany({ where: { tenantId: { in: [tenantA, tenantB] } } });
    await prisma.tenant.deleteMany({ where: { id: { in: [tenantA, tenantB] } } });
    await app.close();
  });

  it('rejects requests with no token and with only an x-tenant-id header', async () => {
    expect((await call('/tickets')).status).toBe(401);
    expect((await call('/tickets', { headers: { 'x-tenant-id': tenantA } })).status).toBe(401);
  });

  it('rejects forged and unsigned tokens', async () => {
    const forged = 'eyJhbGciOiJub25lIn0.' + Buffer.from(JSON.stringify({ sub: agentA, tenantId: tenantA })).toString('base64url') + '.';
    expect((await call('/tickets', { token: forged })).status).toBe(401);
    expect((await call('/tickets', { token: 'garbage' })).status).toBe(401);
  });

  it('logs in with a password and rejects wrong credentials uniformly', async () => {
    const ok = await call('/auth/login', { method: 'POST', body: { tenantSlug: `auth-a-${run}`, email: `agent-${run}@a.test`, password } });
    expect(ok.status).toBe(200);
    const { accessToken } = (await ok.json()) as { accessToken: string };
    expect((await call('/tickets', { token: accessToken })).status).toBe(200);

    const badPw = await call('/auth/login', { method: 'POST', body: { tenantSlug: `auth-a-${run}`, email: `agent-${run}@a.test`, password: 'nope-nope' } });
    const noUser = await call('/auth/login', { method: 'POST', body: { tenantSlug: `auth-a-${run}`, email: 'ghost@a.test', password } });
    expect(badPw.status).toBe(401);
    expect(noUser.status).toBe(401);
    expect(await badPw.text()).toBe(await noUser.text());
  });

  it('blocks a tenant-A token from acting as tenant B via header or path', async () => {
    const token = await tokenFor(tenantA, adminA);
    expect((await call('/tickets', { token, headers: { 'x-tenant-id': tenantB } })).status).toBe(403);
    expect((await call(`/tenants/${tenantB}/calendar`, { token })).status).toBe(403);
    expect((await call(`/tenants/${tenantB}/holidays`, { token })).status).toBe(403);
  });

  it('restricts platform and admin routes by role', async () => {
    const agentToken = await tokenFor(tenantA, agentA);
    const adminToken = await tokenFor(tenantA, adminA);
    expect((await call('/tenants', { token: agentToken })).status).toBe(403);
    expect((await call('/tenants', { token: adminToken })).status).toBe(403); // SYSTEM only
    expect((await call('/webhooks/endpoints', { token: agentToken })).status).toBe(403);
    expect((await call('/webhooks/endpoints', { token: adminToken })).status).toBe(200);
    expect((await call(`/tenants/${tenantA}/holidays`, { method: 'POST', token: agentToken, body: { date: '2027-01-01', name: 'x' } })).status).toBe(403);
  });

  it('takes the claiming agent from the token, not the request body', async () => {
    const adminToken = await tokenFor(tenantA, adminA);
    const agentToken = await tokenFor(tenantA, agentA);
    const created = await call('/tickets', { method: 'POST', token: adminToken, body: { title: 'auth test', description: 'd', priority: 'HIGH' } });
    expect(created.status).toBe(201);
    const { id } = (await created.json()) as { id: string };

    const spoof = await call(`/tickets/${id}/claim`, { method: 'POST', token: agentToken, body: { agentId: agent2A } });
    expect(spoof.status).toBe(403);

    const own = await call(`/tickets/${id}/claim`, { method: 'POST', token: agentToken, body: {} });
    expect(own.status).toBe(200);
    expect(((await own.json()) as { assignedAgentId: string }).assignedAgentId).toBe(agentA);

    // another agent may not transition a ticket assigned to someone else
    const otherToken = await tokenFor(tenantA, agent2A);
    const hijack = await call(`/tickets/${id}/transition`, { method: 'POST', token: otherToken, body: { status: 'IN_PROGRESS' } });
    expect(hijack.status).toBe(403);
  });

  it('only lets agents change their own routing status', async () => {
    const agentToken = await tokenFor(tenantA, agentA);
    expect((await call(`/routing/agents/${agent2A}/status`, { method: 'PATCH', token: agentToken, body: { status: 'OFFLINE' } })).status).toBe(403);
  });

  it('rejects malformed ids with 400 (not 500) on every id route', async () => {
    const admin = await tokenFor(tenantA, adminA);
    const bad = 'not-a-uuid';
    const routes: [string, string][] = [
      ['GET', `/tickets/${bad}`],
      ['GET', `/tickets/${bad}/audit-logs`],
      ['POST', `/tickets/${bad}/claim`],
      ['POST', `/tickets/${bad}/transition`],
      ['PATCH', `/tickets/${bad}`],
      ['PATCH', `/routing/agents/${bad}/status`],
      ['POST', `/routing/agents/${bad}/skills`],
      ['GET', `/tenants/${bad}/calendar`],
      ['GET', `/tenants/${bad}/holidays`],
      ['GET', `/webhooks/endpoints/${bad}`],
      ['POST', `/webhooks/dlq/${bad}/replay`],
      ['POST', `/webhooks/endpoints/${bad}/replay-all`],
      ['GET', `/sla/policies/${bad}`],
    ];
    for (const [method, path] of routes) {
      const res = await call(path, { method, token: admin, body: method === 'GET' ? undefined : {} });
      expect([method, path, res.status]).toEqual([method, path, 400]);
    }
    // a well-formed but unknown id is still a clean 404
    const missing = await call(`/tickets/${uuidv4()}`, { token: admin });
    expect(missing.status).toBe(404);
  });

  it('manages holidays: admins add and delete, ids are tenant-scoped, agents are refused', async () => {
    const admin = await tokenFor(tenantA, adminA);
    const agent = await tokenFor(tenantA, agentA);

    const created = await call(`/tenants/${tenantA}/holidays`, {
      method: 'POST', token: admin, body: { name: 'Founders Day', date: '2031-03-03', isFullDay: true },
    });
    expect(created.status).toBe(201);
    const holiday = (await created.json()) as { id: string; name: string; date: string };
    expect(holiday).toMatchObject({ name: 'Founders Day', date: '2031-03-03' });

    // an agent can read but not delete
    expect((await call(`/tenants/${tenantA}/holidays`, { token: agent })).status).toBe(200);
    expect((await call(`/tenants/${tenantA}/holidays/${holiday.id}`, { method: 'DELETE', token: agent })).status).toBe(403);

    // another tenant's admin can neither delete it through their own path (404) nor through ours (403)
    const adminB = uuidv4();
    await prisma.user.create({ data: { id: adminB, tenantId: tenantB, email: `adminb-${run}@h.test`, name: 'Admin B', role: 'TENANT_ADMIN' } });
    const tokenB = await tokenFor(tenantB, adminB);
    expect((await call(`/tenants/${tenantB}/holidays/${holiday.id}`, { method: 'DELETE', token: tokenB })).status).toBe(404);
    expect((await call(`/tenants/${tenantA}/holidays/${holiday.id}`, { method: 'DELETE', token: tokenB })).status).toBe(403);
    expect(await prisma.tenantHoliday.count({ where: { id: holiday.id } })).toBe(1); // still there

    // the owner deletes it; a repeat is a clean 404, a malformed id a 400
    expect((await call(`/tenants/${tenantA}/holidays/${holiday.id}`, { method: 'DELETE', token: admin })).status).toBe(200);
    expect(await prisma.tenantHoliday.count({ where: { id: holiday.id } })).toBe(0);
    expect((await call(`/tenants/${tenantA}/holidays/${holiday.id}`, { method: 'DELETE', token: admin })).status).toBe(404);
    expect((await call(`/tenants/${tenantA}/holidays/not-a-uuid`, { method: 'DELETE', token: admin })).status).toBe(400);
  });
});
