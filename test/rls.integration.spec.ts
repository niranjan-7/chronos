// @nestjs/schedule ships ESM that this jest setup cannot load; timers are irrelevant to RLS behaviour.
jest.mock('@nestjs/schedule', () => ({
  ScheduleModule: { forRoot: () => ({ module: class ScheduleStubModule {} }) },
  Interval: () => () => undefined,
  Cron: () => () => undefined,
  Timeout: () => () => undefined,
  CronExpression: {},
}));

import { Prisma, PrismaClient } from '@prisma/client';
import { v4 as uuidv4 } from 'uuid';
import { applyRls } from '../scripts/rls-setup';

/**
 * Proves Postgres itself enforces tenant isolation: the runtime role connects without BYPASSRLS, so even
 * queries that forget a tenant filter cannot see or write another tenant's rows.
 */
describe('Row-Level Security (restricted runtime role)', () => {
  const ownerUrl = process.env.DATABASE_URL as string;
  const APP_ROLE = 'chronos_app';
  const APP_PW = 'rls_test_password_1';

  let owner: PrismaClient;
  let appUrl: string;
  let PrismaServiceCtor: typeof import('../src/common/database/prisma.service').PrismaService;
  let app: InstanceType<typeof PrismaServiceCtor>;
  const run = uuidv4().slice(0, 8);
  const tenantA = uuidv4();
  const tenantB = uuidv4();
  const mkTicket = (tenantId: string, n: string) => ({
    tenantId,
    ticketNumber: `RLS-${run}-${n}`,
    title: `ticket ${n}`,
    description: 'd',
  });

  beforeAll(async () => {
    expect(ownerUrl).toBeTruthy();
    await applyRls(ownerUrl, APP_ROLE, APP_PW);

    const u = new URL(ownerUrl);
    u.username = APP_ROLE;
    u.password = APP_PW;
    appUrl = u.toString();

    owner = new PrismaClient({ datasources: { db: { url: ownerUrl } } });
    await owner.tenant.createMany({
      data: [
        { id: tenantA, name: 'RLS A', slug: `rls-a-${run}` },
        { id: tenantB, name: 'RLS B', slug: `rls-b-${run}` },
      ],
    });
    await owner.ticket.createMany({
      data: [mkTicket(tenantA, 'a1'), mkTicket(tenantA, 'a2'), mkTicket(tenantB, 'b1')],
    });

    process.env.DATABASE_URL = appUrl;
    process.env.RLS_ENABLED = 'true';
    ({ PrismaService: PrismaServiceCtor } = await import('../src/common/database/prisma.service'));
    app = new PrismaServiceCtor();
    await app.$connect();
  });

  afterAll(async () => {
    process.env.DATABASE_URL = ownerUrl;
    delete process.env.RLS_ENABLED;
    await app?.$disconnect();
    await owner.ticket.deleteMany({ where: { tenantId: { in: [tenantA, tenantB] } } });
    await owner.tenant.deleteMany({ where: { id: { in: [tenantA, tenantB] } } });
    await owner.$disconnect();
  });

  const mine = { where: { ticketNumber: { startsWith: `RLS-${run}-` } } };

  it('the runtime role is not a superuser and cannot bypass RLS', async () => {
    const rows = await app.asSystem(
      () => app.$queryRaw<{ rolsuper: boolean; rolbypassrls: boolean }[]>`
        SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user`,
    );
    expect(rows[0]).toEqual({ rolsuper: false, rolbypassrls: false });
  });

  it('fails closed: without a tenant or system context nothing is visible or writable', async () => {
    expect(await app.ticket.count(mine)).toBe(0);
    await expect(app.ticket.create({ data: mkTicket(tenantA, 'x1') })).rejects.toThrow();
    expect(await owner.ticket.count({ where: { ticketNumber: `RLS-${run}-x1` } })).toBe(0);
  });

  it('model queries without any tenant filter still only see the current tenant', async () => {
    const a = await app.withTenant(tenantA, () => app.ticket.findMany(mine));
    const b = await app.withTenant(tenantB, () => app.ticket.findMany(mine));
    expect(a.map((t) => t.ticketNumber).sort()).toEqual([`RLS-${run}-a1`, `RLS-${run}-a2`]);
    expect(b.map((t) => t.ticketNumber)).toEqual([`RLS-${run}-b1`]);
  });

  it('cannot read another tenant row by id, even with the right id', async () => {
    const aRow = await owner.ticket.findFirstOrThrow({ where: { ticketNumber: `RLS-${run}-a1` } });
    expect(await app.withTenant(tenantB, () => app.ticket.findUnique({ where: { id: aRow.id } }))).toBeNull();
    expect(await app.withTenant(tenantA, () => app.ticket.findUnique({ where: { id: aRow.id } }))).not.toBeNull();
  });

  it('cannot update or delete another tenant row (silently matches zero rows)', async () => {
    const aRow = await owner.ticket.findFirstOrThrow({ where: { ticketNumber: `RLS-${run}-a1` } });
    const upd = await app.withTenant(tenantB, () =>
      app.ticket.updateMany({ where: { id: aRow.id }, data: { title: 'hacked' } }),
    );
    const del = await app.withTenant(tenantB, () => app.ticket.deleteMany({ where: { id: aRow.id } }));
    expect([upd.count, del.count]).toEqual([0, 0]);
    expect((await owner.ticket.findUniqueOrThrow({ where: { id: aRow.id } })).title).toBe('ticket a1');
  });

  it('cannot insert a row for another tenant (WITH CHECK)', async () => {
    await expect(app.withTenant(tenantB, () => app.ticket.create({ data: mkTicket(tenantA, 'evil') }))).rejects.toThrow();
    await expect(
      app.withTenant(tenantB, () => app.ticket.update({ where: { id: 'none' }, data: {} })),
    ).rejects.toThrow(); // sanity: errors still propagate
    expect(await owner.ticket.count({ where: { ticketNumber: `RLS-${run}-evil` } })).toBe(0);
  });

  it('can insert for its own tenant', async () => {
    const t = await app.withTenant(tenantA, () => app.ticket.create({ data: mkTicket(tenantA, 'a3') }));
    expect(t.tenantId).toBe(tenantA);
  });

  it('raw SQL (tagged template, Prisma.sql and *Unsafe) is scoped too', async () => {
    const tagged = await app.withTenant(tenantB, () =>
      app.$queryRaw<{ n: bigint }[]>`SELECT count(*) AS n FROM tickets WHERE ticket_number LIKE ${`RLS-${run}-%`}`,
    );
    expect(Number(tagged[0].n)).toBe(1);
    const viaSql = await app.withTenant(tenantA, () =>
      app.$queryRaw<{ n: bigint }[]>(Prisma.sql`SELECT count(*) AS n FROM tickets WHERE ticket_number LIKE ${`RLS-${run}-%`}`),
    );
    expect(Number(viaSql[0].n)).toBe(3);
    const unsafe = await app.withTenant(tenantB, () =>
      app.$queryRawUnsafe<{ n: bigint }[]>(`SELECT count(*) AS n FROM tickets WHERE ticket_number LIKE 'RLS-${run}-%'`),
    );
    expect(Number(unsafe[0].n)).toBe(1);
    const exec = await app.withTenant(tenantB, () =>
      app.$executeRaw`UPDATE tickets SET title = 'x' WHERE ticket_number LIKE ${`RLS-${run}-a%`}`,
    );
    expect(exec).toBe(0);
  });

  it('interactive transactions are scoped once at start, for model and raw statements', async () => {
    const out = await app.withTenant(tenantA, () =>
      app.$transaction(async (tx) => {
        const viaModel = await tx.ticket.count(mine);
        const viaRaw = await tx.$queryRaw<{ n: bigint }[]>`SELECT count(*) AS n FROM tickets WHERE ticket_number LIKE ${`RLS-${run}-%`}`;
        return [viaModel, Number(viaRaw[0].n)];
      }),
    );
    expect(out).toEqual([3, 3]);

    await expect(
      app.withTenant(tenantB, () =>
        app.$transaction(async (tx) => {
          await tx.ticket.create({ data: mkTicket(tenantB, 'b2') });
          await tx.ticket.create({ data: mkTicket(tenantA, 'cross') }); // rejected by WITH CHECK
        }),
      ),
    ).rejects.toThrow();
    // the whole transaction rolled back, including the legitimate first insert
    expect(await owner.ticket.count({ where: { ticketNumber: { in: [`RLS-${run}-b2`, `RLS-${run}-cross`] } } })).toBe(0);
  });

  it('concurrent requests for different tenants never leak into each other', async () => {
    const results = await Promise.all(
      Array.from({ length: 40 }, (_, i) => {
        const tenant = i % 2 === 0 ? tenantA : tenantB;
        return app.withTenant(tenant, async () => {
          const rows = await app.ticket.findMany(mine);
          return rows.every((r) => r.tenantId === tenant);
        });
      }),
    );
    expect(results.every(Boolean)).toBe(true);
  });

  it('asSystem sees every tenant (explicit, auditable bypass)', async () => {
    expect(await app.asSystem(() => app.ticket.count(mine))).toBeGreaterThanOrEqual(4);
  });

  it('the tenants table is isolated as well', async () => {
    const seenByA = await app.withTenant(tenantA, () => app.tenant.findMany({ where: { id: { in: [tenantA, tenantB] } } }));
    expect(seenByA.map((t) => t.id)).toEqual([tenantA]);
  });

  it('array-form $transaction is rejected rather than silently unscoped', () => {
    expect(() => (app as any).$transaction([app.ticket.count()])).toThrow(/interactive/i);
  });
});
