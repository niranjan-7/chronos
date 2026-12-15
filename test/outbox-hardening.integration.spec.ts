import { OutboxStatus } from '@prisma/client';
import { v4 as uuidv4 } from 'uuid';
import { PrismaService } from '../src/common/database/prisma.service';
import { OutboxRelayService } from '../src/modules/outbox/services/outbox-relay.service';
import { OUTBOX_EVENT_TICKET_CLAIMED } from '../src/modules/outbox/outbox.constants';

type Emitted = { tenantId: string; ticketId: string; marker: string };

describe('Outbox hardening: ordering, multi-replica claims, reaper and retention', () => {
  let prisma: PrismaService;
  let tenantId: string;
  let emitted: Emitted[];
  let failOnce: Set<string>;
  const relays: OutboxRelayService[] = [];

  const makeRelay = () => {
    const emitter = {
      emit: (_name: string, evt: { tenantId: string; ticketId: string; actorId?: string }) => {
        if (evt.tenantId !== tenantId) return;
        const marker = evt.actorId as string;
        if (failOnce.has(marker)) {
          failOnce.delete(marker);
          throw new Error(`injected failure for ${marker}`);
        }
        emitted.push({ tenantId: evt.tenantId, ticketId: evt.ticketId, marker });
      },
    };
    const relay = new OutboxRelayService(prisma, { get: () => undefined } as any, {} as any, {} as any, {} as any, {} as any, emitter as any);
    relays.push(relay);
    return relay;
  };

  const insertEvents = async (rows: { ticketId: string; marker: string }[]) => {
    // sequential inserts => ascending seq in the given order
    for (const r of rows) {
      await prisma.outboxEvent.create({
        data: {
          tenantId,
          aggregateType: 'TICKET',
          aggregateId: r.ticketId,
          eventType: OUTBOX_EVENT_TICKET_CLAIMED,
          payload: { tenantId, ticketId: r.ticketId, agentId: r.marker, status: 'ASSIGNED' },
        },
      });
    }
  };

  const drain = async (relay: OutboxRelayService, rounds = 6) => {
    for (let i = 0; i < rounds; i++) await relay.processPendingEvents();
  };

  beforeAll(async () => {
    prisma = new PrismaService();
    await prisma.$connect();
    const t = await prisma.tenant.create({ data: { name: 'outbox-hardening', slug: `obh-${Date.now()}` } });
    tenantId = t.id;
  });

  beforeEach(async () => {
    emitted = [];
    failOnce = new Set();
    await prisma.outboxEvent.deleteMany({ where: { tenantId } });
  });

  afterEach(async () => {
    // stop follow-up processing timers so a relay from one test cannot touch the next test's rows
    for (const r of relays.splice(0)) await r.onModuleDestroy();
  });

  afterAll(async () => {
    await prisma.outboxEvent.deleteMany({ where: { tenantId } });
    await prisma.tenant.delete({ where: { id: tenantId } });
    await prisma.$disconnect();
  });

  it('delivers events of one ticket strictly in insert order, one per batch per ticket', async () => {
    const x = uuidv4();
    const y = uuidv4();
    await insertEvents([
      { ticketId: x, marker: 'x1' },
      { ticketId: x, marker: 'x2' },
      { ticketId: y, marker: 'y1' },
      { ticketId: x, marker: 'x3' },
    ]);
    const relay = makeRelay();

    await relay.processPendingEvents();
    // x1 and y1 only; x2/x3 are held behind x1 (count only our tenant: the dev DB is shared)
    expect(await prisma.outboxEvent.count({ where: { tenantId, status: OutboxStatus.PUBLISHED } })).toBe(2);
    expect(emitted.map((e) => e.marker).sort()).toEqual(['x1', 'y1']);

    await drain(relay);
    expect(emitted.filter((e) => e.ticketId === x).map((e) => e.marker)).toEqual(['x1', 'x2', 'x3']);
    expect(emitted.filter((e) => e.ticketId === y).map((e) => e.marker)).toEqual(['y1']);
  });

  it('does not let a later event overtake an earlier one that is waiting to retry', async () => {
    const x = uuidv4();
    await insertEvents([
      { ticketId: x, marker: 'a1' },
      { ticketId: x, marker: 'a2' },
    ]);
    failOnce.add('a1');
    const relay = makeRelay();

    await drain(relay, 3);

    expect(emitted).toEqual([]); // a2 must not be published while a1 is pending retry
    const rows = await prisma.outboxEvent.findMany({ where: { tenantId }, orderBy: { seq: 'asc' } });
    expect(rows.map((r) => r.status)).toEqual([OutboxStatus.PENDING, OutboxStatus.PENDING]);
    expect(rows[0].retryCount).toBe(1);
    expect(rows[0].nextAttemptAt.getTime()).toBeGreaterThan(Date.now());

    // once a1 becomes due, both are delivered in order
    await prisma.outboxEvent.update({ where: { id: rows[0].id }, data: { nextAttemptAt: new Date(Date.now() - 1000) } });
    await drain(relay);
    expect(emitted.map((e) => e.marker)).toEqual(['a1', 'a2']);
  });

  it('two relay replicas claiming concurrently never process the same event twice', async () => {
    const rows = Array.from({ length: 60 }, (_, i) => ({ ticketId: uuidv4(), marker: `m${i}` }));
    await insertEvents(rows);
    const [r1, r2] = [makeRelay(), makeRelay()];

    await Promise.all([drain(r1, 4), drain(r2, 4)]);

    const markers = emitted.map((e) => e.marker);
    expect(markers).toHaveLength(60);
    expect(new Set(markers).size).toBe(60);
    const pending = await prisma.outboxEvent.count({ where: { tenantId, status: { not: OutboxStatus.PUBLISHED } } });
    expect(pending).toBe(0);
  });

  it('reaper returns stale PROCESSING rows to PENDING, dead-letters exhausted ones, and spares fresh ones', async () => {
    const base = {
      tenantId,
      aggregateType: 'TICKET',
      payload: {},
      eventType: OUTBOX_EVENT_TICKET_CLAIMED,
      status: OutboxStatus.PROCESSING,
    };
    const stale = await prisma.outboxEvent.create({
      data: { ...base, aggregateId: uuidv4(), retryCount: 0, processingStartedAt: new Date(Date.now() - 5 * 60_000) },
    });
    const exhausted = await prisma.outboxEvent.create({
      data: { ...base, aggregateId: uuidv4(), retryCount: 4, processingStartedAt: new Date(Date.now() - 5 * 60_000) },
    });
    const fresh = await prisma.outboxEvent.create({
      data: { ...base, aggregateId: uuidv4(), processingStartedAt: new Date() },
    });

    const relay = makeRelay();
    const reaped = await relay.reapStuckEvents(60_000);
    await relay.onModuleDestroy(); // stop the follow-up processing timer

    expect(reaped).toBeGreaterThanOrEqual(2); // other suites may leave stale rows in the shared dev DB
    const get = (id: string) => prisma.outboxEvent.findUniqueOrThrow({ where: { id } });
    const s = await get(stale.id);
    expect([s.status, s.retryCount]).toEqual([OutboxStatus.PENDING, 1]);
    expect(s.processingStartedAt).toBeNull();
    expect((await get(exhausted.id)).status).toBe(OutboxStatus.DEAD_LETTER);
    expect((await get(fresh.id)).status).toBe(OutboxStatus.PROCESSING);
  });

  it('retention deletes old PUBLISHED rows only', async () => {
    const mk = (status: OutboxStatus, ageDays: number) =>
      prisma.outboxEvent.create({
        data: {
          tenantId,
          aggregateType: 'TICKET',
          aggregateId: uuidv4(),
          eventType: OUTBOX_EVENT_TICKET_CLAIMED,
          payload: {},
          status,
          processedAt: new Date(Date.now() - ageDays * 86_400_000),
        },
      });
    const oldPub = await mk(OutboxStatus.PUBLISHED, 10);
    const recentPub = await mk(OutboxStatus.PUBLISHED, 1);
    const oldDead = await mk(OutboxStatus.DEAD_LETTER, 30);

    const relay = makeRelay();
    const deleted = await relay.purgePublishedEvents(7);

    expect(deleted).toBeGreaterThanOrEqual(1);
    expect(await prisma.outboxEvent.findUnique({ where: { id: oldPub.id } })).toBeNull();
    expect(await prisma.outboxEvent.findUnique({ where: { id: recentPub.id } })).not.toBeNull();
    expect(await prisma.outboxEvent.findUnique({ where: { id: oldDead.id } })).not.toBeNull();
  });
});
