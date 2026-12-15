import Redis from 'ioredis';
import { OutboxStatus, TicketPriority, TicketStatus } from '@prisma/client';
import { PrismaService } from '../src/common/database/prisma.service';
import { AnalyticsMetricsService } from '../src/modules/analytics/services/analytics-metrics.service';

describe('Live metrics reconcile (real PostgreSQL + Redis)', () => {
  let prisma: PrismaService;
  let redis: Redis;
  let metrics: AnalyticsMetricsService;
  let tenantId: string;
  let seq = 0;

  const mk = (status: TicketStatus, priority: TicketPriority, extra: Record<string, unknown> = {}) =>
    prisma.ticket.create({
      data: { tenantId, ticketNumber: `MR-${Date.now()}-${++seq}`, title: 't', description: 'd', status, priority, ...extra },
    });

  beforeAll(async () => {
    prisma = new PrismaService();
    await prisma.$connect();
    redis = new Redis({
      host: process.env.REDIS_HOST || 'localhost',
      port: parseInt(process.env.REDIS_PORT || '6379', 10),
      password: process.env.REDIS_PASSWORD || 'redis_secret',
    });
    metrics = new AnalyticsMetricsService(redis, prisma);
    tenantId = (await prisma.tenant.create({ data: { name: 'mr', slug: `mr-${Date.now()}` } })).id;

    await mk(TicketStatus.OPEN, TicketPriority.URGENT);
    await mk(TicketStatus.OPEN, TicketPriority.LOW);
    await mk(TicketStatus.ASSIGNED, TicketPriority.HIGH);
    await mk(TicketStatus.IN_PROGRESS, TicketPriority.HIGH, { isWarningSent: true });
    await mk(TicketStatus.RESOLVED, TicketPriority.MEDIUM, { isWarningSent: true, isBreached: true });
  });

  afterAll(async () => {
    await redis.del(metrics.getRedisKey(tenantId));
    await prisma.outboxEvent.deleteMany({ where: { tenantId } });
    await prisma.ticket.deleteMany({ where: { tenantId } });
    await prisma.tenant.delete({ where: { id: tenantId } });
    await redis.quit();
    await prisma.$disconnect();
  });

  it('computes all counters from one snapshot with the documented definitions', async () => {
    const m = await metrics.computeDbMetrics(tenantId);
    expect(m).toMatchObject({
      total_tickets: 5, open_count: 2, assigned_count: 1, in_progress_count: 1, resolved_count: 1,
      breached_count: 1,
      at_risk_count: 1, // the resolved ticket is excluded from at-risk
      priority_urgent_count: 1, priority_high_count: 2, priority_medium_count: 1, priority_low_count: 1,
    });
  });

  it('rebuilds a missing hash, then reports in-sync', async () => {
    await redis.del(metrics.getRedisKey(tenantId));
    expect((await metrics.reconcileTenant(tenantId, { graceMs: 0 })).status).toBe('REBUILT_MISSING');
    expect((await metrics.reconcileTenant(tenantId, { graceMs: 0 })).status).toBe('IN_SYNC');
  });

  it('repairs drift (double-applied, lost and negative counters)', async () => {
    const key = metrics.getRedisKey(tenantId);
    await redis.hset(key, { open_count: '-3', assigned_count: '4', at_risk_count: '9', priority_low_count: '0' });

    const r = await metrics.reconcileTenant(tenantId, { graceMs: 0 });
    expect(r.status).toBe('REPAIRED');
    expect(Object.keys(r.drift).sort()).toEqual(['assigned_count', 'at_risk_count', 'open_count', 'priority_low_count']);

    const live = await metrics.getLiveMetrics(tenantId);
    expect(live!.summary.openCount).toBe(2);
    expect(live!.summary.assignedCount).toBe(1);
    expect(live!.summary.atRiskCount).toBe(1);
    expect(live!.priorities.low).toBe(1);
    expect(Object.keys(await metrics.detectDrift(tenantId))).toHaveLength(0);
  });

  it('does not touch the hash while the tenant has unrelayed outbox events', async () => {
    const key = metrics.getRedisKey(tenantId);
    await redis.hset(key, { open_count: '42' });
    const ev = await prisma.outboxEvent.create({
      data: { tenantId, aggregateType: 'TICKET', aggregateId: '00000000-0000-4000-8000-0000000000aa', eventType: 'ticket.claimed', payload: {}, status: OutboxStatus.PENDING },
    });

    const r = await metrics.reconcileTenant(tenantId, { graceMs: 0 });
    expect(r.status).toBe('DEFERRED_IN_FLIGHT');
    expect(await redis.hget(key, 'open_count')).toBe('42');

    await prisma.outboxEvent.delete({ where: { id: ev.id } });
    expect((await metrics.reconcileTenant(tenantId, { graceMs: 0 })).status).toBe('REPAIRED');
    expect(await redis.hget(key, 'open_count')).toBe('2');
  });
});
