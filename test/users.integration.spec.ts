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
import { hashPassword } from '../src/modules/auth/password.util';

describe('User management API', () => {
  const run = uuidv4().slice(0, 8);
  const slugA = `users-a-${run}`;
  const slugB = `users-b-${run}`;
  const tenantA = uuidv4();
  const tenantB = uuidv4();
  const password = 'initial-password-123';

  const ids = {
    adminA: uuidv4(),
    adminA2: uuidv4(),
    supervisorA: uuidv4(),
    agentA: uuidv4(),
    agent2A: uuidv4(),
    systemA: uuidv4(),
    adminB: uuidv4(),
  };
  const emailOf = (key: string) => `${key.toLowerCase()}-${run}@users.test`;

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
  const json = async (res: Response) => (await res.json()) as any;
  const tokenFor = async (tenantId: string, userId: string) => (await auth.devToken(tenantId, userId)).accessToken as string;
  const login = async (slug: string, email: string, pw: string) => {
    const res = await call('/auth/login', { method: 'POST', body: { tenantSlug: slug, email, password: pw } });
    return { status: res.status, token: res.status === 200 ? ((await res.json()) as any).accessToken : undefined };
  };
  const dbUser = (id: string) => owner.user.findUniqueOrThrow({ where: { id } });

  beforeAll(async () => {
    owner = new PrismaClient();
    const passwordHash = await hashPassword(password);
    await owner.tenant.createMany({
      data: [
        { id: tenantA, name: `A ${run}`, slug: slugA },
        { id: tenantB, name: `B ${run}`, slug: slugB },
      ],
    });
    const mk = (key: keyof typeof ids, tenantId: string, role: any) => ({
      id: ids[key], tenantId, email: emailOf(key), name: `User ${key}`, role, passwordHash,
    });
    await owner.user.createMany({
      data: [
        mk('adminA', tenantA, 'TENANT_ADMIN'),
        mk('adminA2', tenantA, 'TENANT_ADMIN'),
        mk('supervisorA', tenantA, 'SUPERVISOR'),
        mk('agentA', tenantA, 'AGENT'),
        mk('agent2A', tenantA, 'AGENT'),
        mk('systemA', tenantA, 'SYSTEM'),
        mk('adminB', tenantB, 'TENANT_ADMIN'),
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
    await owner.tenant.deleteMany({ where: { id: { in: [tenantA, tenantB] } } }); // cascades users
    await owner.$disconnect();
  });

  describe('reading', () => {
    it('lists only the caller tenant to supervisors/admins and never exposes secrets', async () => {
      const res = await call('/users?take=100', { token: await tokenFor(tenantA, ids.supervisorA) });
      expect(res.status).toBe(200);
      const body = await json(res);
      expect(body.items.map((u: any) => u.id).sort()).toEqual(
        [ids.adminA, ids.adminA2, ids.supervisorA, ids.agentA, ids.agent2A, ids.systemA].sort(),
      );
      expect(body.items.some((u: any) => u.id === ids.adminB)).toBe(false);
      expect(JSON.stringify(body)).not.toMatch(/passwordHash|scrypt\$|tokenVersion/);
    });

    it('forbids agents from listing, lets everyone read their own profile, hides other tenants', async () => {
      const agent = await tokenFor(tenantA, ids.agentA);
      expect((await call('/users', { token: agent })).status).toBe(403);
      expect((await json(await call('/users/me', { token: agent }))).id).toBe(ids.agentA);
      expect((await call(`/users/${ids.agentA}`, { token: agent })).status).toBe(200);
      expect((await call(`/users/${ids.agent2A}`, { token: agent })).status).toBe(403);
      const sup = await tokenFor(tenantA, ids.supervisorA);
      expect((await call(`/users/${ids.agent2A}`, { token: sup })).status).toBe(200);
      expect((await call(`/users/${ids.adminB}`, { token: sup })).status).toBe(404);
    });

    it('filters, searches and paginates', async () => {
      const sup = await tokenFor(tenantA, ids.supervisorA);
      const agents = await json(await call('/users?role=AGENT', { token: sup }));
      expect(agents.total).toBe(2);
      const page = await json(await call('/users?take=2&skip=0', { token: sup }));
      expect([page.items.length, page.total, page.take]).toEqual([2, 6, 2]);
      const search = await json(await call(`/users?q=${encodeURIComponent(emailOf('agent2A').toUpperCase())}`, { token: sup }));
      expect(search.items.map((u: any) => u.id)).toEqual([ids.agent2A]);
      expect((await call('/users?take=1000', { token: sup })).status).toBe(400);
      expect((await call('/users?role=WIZARD', { token: sup })).status).toBe(400);
    });
  });

  describe('creating and updating', () => {
    let createdId: string;

    it('lets an admin create a user who can sign in; email is case-insensitive and unique', async () => {
      const admin = await tokenFor(tenantA, ids.adminA);
      const res = await call('/users', {
        method: 'POST',
        token: admin,
        body: { email: `New.Agent-${run}@Users.Test`, name: 'New Agent', role: 'AGENT', password: 'new-agent-pass-12', maxConcurrentTickets: 3 },
      });
      expect(res.status).toBe(201);
      const body = await json(res);
      createdId = body.id;
      expect(body).toMatchObject({ role: 'AGENT', isActive: true, maxConcurrentTickets: 3, email: `new.agent-${run}@users.test` });
      expect(JSON.stringify(body)).not.toMatch(/passwordHash|scrypt\$|new-agent-pass/);

      expect((await login(slugA, `NEW.AGENT-${run}@users.test`, 'new-agent-pass-12')).status).toBe(200);

      const dup = await call('/users', {
        method: 'POST', token: admin,
        body: { email: `NEW.agent-${run}@users.test`, name: 'Dup', role: 'AGENT', password: 'another-pass-1234' },
      });
      expect(dup.status).toBe(409);
    });

    it('validates input and restricts who may create', async () => {
      const admin = await tokenFor(tenantA, ids.adminA);
      const bad = (body: object) => call('/users', { method: 'POST', token: admin, body });
      const ok = { email: `v-${run}@users.test`, name: 'V', role: 'AGENT', password: 'valid-password-12' };
      expect((await bad({ ...ok, role: 'SYSTEM' })).status).toBe(400); // platform role not assignable
      expect((await bad({ ...ok, role: 'GOD' })).status).toBe(400);
      expect((await bad({ ...ok, password: 'short' })).status).toBe(400);
      expect((await bad({ ...ok, email: 'nope' })).status).toBe(400);
      expect((await bad({ ...ok, maxConcurrentTickets: 500 })).status).toBe(400);
      expect((await bad({ ...ok, tenantId: tenantB })).status).toBe(400); // cannot choose the tenant
      expect((await bad({ ...ok, isActive: false })).status).toBe(400);

      const sup = await tokenFor(tenantA, ids.supervisorA);
      expect((await call('/users', { method: 'POST', token: sup, body: ok })).status).toBe(403);
      const agent = await tokenFor(tenantA, ids.agentA);
      expect((await call('/users', { method: 'POST', token: agent, body: ok })).status).toBe(403);
      expect(await owner.user.count({ where: { email: ok.email } })).toBe(0);
    });

    it('applies role changes to the very next request on the existing token', async () => {
      const admin = await tokenFor(tenantA, ids.adminA);
      const agentToken = await tokenFor(tenantA, createdId);
      expect((await call('/users', { token: agentToken })).status).toBe(403);

      const res = await call(`/users/${createdId}`, { method: 'PATCH', token: admin, body: { role: 'SUPERVISOR', name: 'Promoted' } });
      expect(res.status).toBe(200);
      expect(await json(res)).toMatchObject({ role: 'SUPERVISOR', name: 'Promoted' });
      expect((await call('/users', { token: agentToken })).status).toBe(200); // same token, new role

      await call(`/users/${createdId}`, { method: 'PATCH', token: admin, body: { role: 'AGENT' } });
      expect((await call('/users', { token: agentToken })).status).toBe(403); // and back
    });

    it('protects: own role, platform users, unknown fields and other tenants', async () => {
      const admin = await tokenFor(tenantA, ids.adminA);
      expect((await call(`/users/${ids.adminA}`, { method: 'PATCH', token: admin, body: { role: 'AGENT' } })).status).toBe(403);
      expect((await call(`/users/${ids.systemA}`, { method: 'PATCH', token: admin, body: { name: 'x' } })).status).toBe(403);
      expect((await call(`/users/${ids.agentA}`, { method: 'PATCH', token: admin, body: { passwordHash: 'x' } })).status).toBe(400);
      expect((await call(`/users/${ids.agentA}`, { method: 'PATCH', token: admin, body: { tenantId: tenantB } })).status).toBe(400);
      expect((await call(`/users/${ids.adminB}`, { method: 'PATCH', token: admin, body: { name: 'x' } })).status).toBe(404);
      expect((await dbUser(ids.adminB)).name).toBe('User adminB');
    });
  });

  describe('deactivation and token revocation', () => {
    it('kills existing sessions immediately, blocks sign-in, and does not resurrect old tokens on re-activation', async () => {
      const admin = await tokenFor(tenantA, ids.adminA);
      const victimToken = await tokenFor(tenantA, ids.agent2A);
      expect((await call('/users/me', { token: victimToken })).status).toBe(200);
      await owner.user.update({ where: { id: ids.agent2A }, data: { status: 'ONLINE' } });

      const res = await call(`/users/${ids.agent2A}/deactivate`, { method: 'POST', token: admin });
      expect(res.status).toBe(200);
      expect(await json(res)).toMatchObject({ isActive: false, status: 'OFFLINE' });

      expect((await call('/users/me', { token: victimToken })).status).toBe(401); // same, still-valid-signature token
      expect((await login(slugA, emailOf('agent2A'), password)).status).toBe(401);
      expect((await auth.verify(victimToken)) !== null).toBe(true); // signature alone is still fine: the DB check is what stops it

      const re = await call(`/users/${ids.agent2A}/activate`, { method: 'POST', token: admin });
      expect(re.status).toBe(200);
      expect((await call('/users/me', { token: victimToken })).status).toBe(401); // old token stays dead
      expect((await login(slugA, emailOf('agent2A'), password)).status).toBe(200); // a fresh sign-in works
    });

    it('cannot deactivate yourself, a platform user, or a user in another tenant', async () => {
      const admin = await tokenFor(tenantA, ids.adminA);
      expect((await call(`/users/${ids.adminA}/deactivate`, { method: 'POST', token: admin })).status).toBe(403);
      expect((await call(`/users/${ids.systemA}/deactivate`, { method: 'POST', token: admin })).status).toBe(403);
      expect((await call(`/users/${ids.adminB}/deactivate`, { method: 'POST', token: admin })).status).toBe(404);
      expect((await dbUser(ids.adminB)).isActive).toBe(true);
    });

    it('refuses to remove or demote the last active tenant admin', async () => {
      // a platform (SYSTEM) operator acts in tenant A; there are two admins, so remove one first
      const sys = await tokenFor(tenantA, ids.systemA);
      expect((await call(`/users/${ids.adminA2}/deactivate`, { method: 'POST', token: sys })).status).toBe(200);

      const last = await call(`/users/${ids.adminA}/deactivate`, { method: 'POST', token: sys });
      expect(last.status).toBe(409);
      expect((await json(last)).message).toMatch(/last active tenant administrator/i);
      const demote = await call(`/users/${ids.adminA}`, { method: 'PATCH', token: sys, body: { role: 'AGENT' } });
      expect(demote.status).toBe(409);
      expect((await dbUser(ids.adminA))).toMatchObject({ isActive: true, role: 'TENANT_ADMIN' });

      await call(`/users/${ids.adminA2}/activate`, { method: 'POST', token: sys }); // restore for later tests
    });

    it('two admins deactivating each other at once can never leave the tenant without an admin', async () => {
      const t1 = await tokenFor(tenantA, ids.adminA);
      const t2 = await tokenFor(tenantA, ids.adminA2);
      const results = await Promise.all([
        call(`/users/${ids.adminA2}/deactivate`, { method: 'POST', token: t1 }),
        call(`/users/${ids.adminA}/deactivate`, { method: 'POST', token: t2 }),
      ]);
      const statuses = results.map((r) => r.status).sort();
      expect(statuses.filter((s) => s === 200).length).toBeLessThanOrEqual(1);
      const activeAdmins = await owner.user.count({ where: { tenantId: tenantA, role: 'TENANT_ADMIN', isActive: true } });
      expect(activeAdmins).toBeGreaterThanOrEqual(1);

      await owner.user.updateMany({ where: { id: { in: [ids.adminA, ids.adminA2] } }, data: { isActive: true } });
    });
  });

  describe('passwords', () => {
    it('admin reset generates a one-time password, ends every session, and cannot target yourself', async () => {
      const admin = await tokenFor(tenantA, ids.adminA);
      const old = await tokenFor(tenantA, ids.agentA);

      const res = await call(`/users/${ids.agentA}/reset-password`, { method: 'POST', token: admin, body: {} });
      expect(res.status).toBe(200);
      const body = await json(res);
      expect(body.temporaryPassword).toEqual(expect.any(String));
      expect(body.temporaryPassword.length).toBeGreaterThanOrEqual(20);
      expect(body.sessionsRevoked).toBe(true);

      expect((await call('/users/me', { token: old })).status).toBe(401);
      expect((await login(slugA, emailOf('agentA'), password)).status).toBe(401);
      expect((await login(slugA, emailOf('agentA'), body.temporaryPassword)).status).toBe(200);

      expect((await call(`/users/${ids.adminA}/reset-password`, { method: 'POST', token: admin, body: {} })).status).toBe(403);
    });

    it('admin reset with a chosen password never echoes it back', async () => {
      const admin = await tokenFor(tenantA, ids.adminA);
      const res = await call(`/users/${ids.agentA}/reset-password`, { method: 'POST', token: admin, body: { newPassword: 'chosen-by-admin-12' } });
      expect(res.status).toBe(200);
      const body = await json(res);
      expect(body.temporaryPassword).toBeUndefined();
      expect(JSON.stringify(body)).not.toContain('chosen-by-admin-12');
      expect((await login(slugA, emailOf('agentA'), 'chosen-by-admin-12')).status).toBe(200);
      expect((await call(`/users/${ids.agentA}/reset-password`, { method: 'POST', token: admin, body: { newPassword: 'short' } })).status).toBe(400);
    });

    it('self-service change: verifies the current password, ends other sessions, keeps this one alive', async () => {
      const token = (await login(slugA, emailOf('agentA'), 'chosen-by-admin-12')).token as string;
      const other = (await login(slugA, emailOf('agentA'), 'chosen-by-admin-12')).token as string;

      const wrong = await call('/users/me/password', { method: 'POST', token, body: { currentPassword: 'nope-nope-nope', newPassword: 'my-new-password-12' } });
      expect(wrong.status).toBe(403);
      const same = await call('/users/me/password', { method: 'POST', token, body: { currentPassword: 'chosen-by-admin-12', newPassword: 'chosen-by-admin-12' } });
      expect(same.status).toBe(400);
      const weak = await call('/users/me/password', { method: 'POST', token, body: { currentPassword: 'chosen-by-admin-12', newPassword: 'short' } });
      expect(weak.status).toBe(400);

      const res = await call('/users/me/password', { method: 'POST', token, body: { currentPassword: 'chosen-by-admin-12', newPassword: 'my-new-password-12' } });
      expect(res.status).toBe(200);
      const fresh = (await json(res)).accessToken as string;
      expect(fresh).toEqual(expect.any(String));

      expect((await call('/users/me', { token })).status).toBe(401); // the token used to change it
      expect((await call('/users/me', { token: other })).status).toBe(401); // a different session
      expect((await call('/users/me', { token: fresh })).status).toBe(200); // the replacement
      expect((await login(slugA, emailOf('agentA'), 'chosen-by-admin-12')).status).toBe(401);
      expect((await login(slugA, emailOf('agentA'), 'my-new-password-12')).status).toBe(200);
    });
  });
});
