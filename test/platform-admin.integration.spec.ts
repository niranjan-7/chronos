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
import { createPlatformAdmin } from '../scripts/create-platform-admin';

describe('Platform admin bootstrap and tenant provisioning', () => {
  const run = uuidv4().slice(0, 8);
  const platformSlug = `platform-${run}`;
  const adminEmail = `Ops-${run}@Example.com`; // mixed case on purpose: stored and matched lower-case
  const adminPassword = 'a-long-bootstrap-password';
  const createdSlugs: string[] = [platformSlug];

  let prisma: PrismaClient;
  let app: INestApplication;
  let base: string;

  const call = (path: string, init: { method?: string; token?: string; body?: unknown } = {}) =>
    fetch(`${base}${path}`, {
      method: init.method ?? 'GET',
      headers: { 'Content-Type': 'application/json', ...(init.token ? { Authorization: `Bearer ${init.token}` } : {}) },
      body: init.body ? JSON.stringify(init.body) : undefined,
    });
  const login = async (tenantSlug: string, email: string, password: string) => {
    const res = await call('/auth/login', { method: 'POST', body: { tenantSlug, email, password } });
    return { status: res.status, token: res.status === 200 ? ((await res.json()) as any).accessToken : undefined };
  };

  beforeAll(async () => {
    prisma = new PrismaClient();
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
    await app.listen(0);
    base = (await app.getUrl()).replace('[::1]', 'localhost');
  });

  afterAll(async () => {
    await app?.close();
    await prisma.tenant.deleteMany({ where: { slug: { in: createdSlugs } } }); // cascades users
    await prisma.$disconnect();
  });

  describe('createPlatformAdmin (the admin:create command)', () => {
    it('creates the platform tenant and a SYSTEM user with a lower-cased email and a hashed password', async () => {
      const r = await createPlatformAdmin(prisma, {
        email: adminEmail,
        tenantSlug: platformSlug,
        password: adminPassword,
      });
      expect(r.created).toBe(true);
      expect(r.generatedPassword).toBeUndefined(); // supplied passwords are never echoed back
      const user = await prisma.user.findUniqueOrThrow({ where: { id: r.userId } });
      expect(user.role).toBe('SYSTEM');
      expect(user.email).toBe(adminEmail.toLowerCase());
      expect(user.passwordHash).toMatch(/^scrypt\$[0-9a-f]+\$[0-9a-f]+$/);
      expect(user.passwordHash).not.toContain(adminPassword);
    });

    it('refuses to overwrite an existing admin unless asked, and resets the password when asked', async () => {
      await expect(
        createPlatformAdmin(prisma, { email: adminEmail, tenantSlug: platformSlug, password: 'another-long-password' }),
      ).rejects.toThrow(/already exists/);
      expect((await login(platformSlug, adminEmail, adminPassword)).status).toBe(200); // unchanged

      const r = await createPlatformAdmin(prisma, {
        email: adminEmail,
        tenantSlug: platformSlug,
        password: 'a-brand-new-password',
        resetPassword: true,
      });
      expect(r.created).toBe(false);
      expect((await login(platformSlug, adminEmail, adminPassword)).status).toBe(401);
      expect((await login(platformSlug, adminEmail, 'a-brand-new-password')).status).toBe(200);
      // restore for the following tests
      await createPlatformAdmin(prisma, { email: adminEmail, tenantSlug: platformSlug, password: adminPassword, resetPassword: true });
    });

    it('generates a strong password when none is supplied and returns it once', async () => {
      const slug = `platform-gen-${run}`;
      createdSlugs.push(slug);
      const r = await createPlatformAdmin(prisma, { email: `gen-${run}@example.com`, tenantSlug: slug });
      expect(r.generatedPassword).toBeDefined();
      expect(r.generatedPassword!.length).toBeGreaterThanOrEqual(24);
      expect((await login(slug, `gen-${run}@example.com`, r.generatedPassword!)).status).toBe(200);
    });

    it('rejects weak passwords, bad emails and bad slugs', async () => {
      await expect(createPlatformAdmin(prisma, { email: 'x@example.com', password: 'short' })).rejects.toThrow(/at least 12/);
      await expect(createPlatformAdmin(prisma, { email: 'not-an-email', password: adminPassword })).rejects.toThrow(/valid email/);
      await expect(
        createPlatformAdmin(prisma, { email: 'x@example.com', password: adminPassword, tenantSlug: 'Bad Slug' }),
      ).rejects.toThrow(/slug/i);
    });

    it('never promotes an existing non-SYSTEM user to SYSTEM', async () => {
      const slug = `platform-promo-${run}`;
      createdSlugs.push(slug);
      const t = await prisma.tenant.create({ data: { name: 'promo', slug } });
      await prisma.user.create({ data: { tenantId: t.id, email: `agent-${run}@example.com`, name: 'A', role: 'AGENT' } });
      await expect(
        createPlatformAdmin(prisma, { email: `agent-${run}@example.com`, tenantSlug: slug, password: adminPassword, resetPassword: true }),
      ).rejects.toThrow(/refusing to promote/);
    });
  });

  describe('POST /tenants with a first admin', () => {
    let sysToken: string;
    const newSlug = `acme-${run}`;
    const newAdminEmail = `Owner-${run}@Acme.test`;
    const newAdminPassword = 'owner-password-1234';

    beforeAll(async () => {
      sysToken = (await login(platformSlug, adminEmail, adminPassword)).token;
      expect(sysToken).toBeDefined();
    });

    it('provisions a tenant plus its admin, who can immediately sign in and work', async () => {
      createdSlugs.push(newSlug);
      const res = await call('/tenants', {
        method: 'POST',
        token: sysToken,
        body: { name: 'Acme', slug: newSlug, admin: { email: newAdminEmail, name: 'Owner', password: newAdminPassword } },
      });
      expect(res.status).toBe(201);
      const body = (await res.json()) as any;
      expect(body.admin).toMatchObject({ email: newAdminEmail.toLowerCase(), role: 'TENANT_ADMIN' });
      expect(JSON.stringify(body)).not.toContain(newAdminPassword);
      expect(JSON.stringify(body)).not.toMatch(/passwordHash|scrypt\$/);

      const signIn = await login(newSlug, newAdminEmail, newAdminPassword); // case-insensitive email
      expect(signIn.status).toBe(200);
      const ticket = await call('/tickets', {
        method: 'POST',
        token: signIn.token,
        body: { title: 'first ticket', description: 'd', priority: 'LOW' },
      });
      expect(ticket.status).toBe(201);
    });

    it('still creates a bare tenant when no admin is given', async () => {
      const slug = `bare-${run}`;
      createdSlugs.push(slug);
      const res = await call('/tenants', { method: 'POST', token: sysToken, body: { name: 'Bare', slug } });
      expect(res.status).toBe(201);
      expect(((await res.json()) as any).admin).toBeUndefined();
    });

    it('rejects a weak admin password and leaves no half-created tenant', async () => {
      const slug = `weak-${run}`;
      const res = await call('/tenants', {
        method: 'POST',
        token: sysToken,
        body: { name: 'Weak', slug, admin: { email: 'a@weak.test', name: 'A', password: 'short' } },
      });
      expect(res.status).toBe(400);
      expect(await prisma.tenant.count({ where: { slug } })).toBe(0);
    });

    it('rejects a duplicate slug with 409', async () => {
      const res = await call('/tenants', { method: 'POST', token: sysToken, body: { name: 'Dup', slug: newSlug } });
      expect(res.status).toBe(409);
    });

    it('is reserved for SYSTEM users: a tenant admin cannot provision tenants', async () => {
      const tenantAdmin = (await login(newSlug, newAdminEmail, newAdminPassword)).token;
      const res = await call('/tenants', { method: 'POST', token: tenantAdmin, body: { name: 'Nope', slug: `nope-${run}` } });
      expect(res.status).toBe(403);
      expect(await prisma.tenant.count({ where: { slug: `nope-${run}` } })).toBe(0);
    });
  });
});
