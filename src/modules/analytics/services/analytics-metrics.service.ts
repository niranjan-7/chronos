import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import Redis from 'ioredis';
import { REDIS_CLIENT } from '../../../common/database/redis.provider';
import { PrismaService, runInTenant } from '../../../common/database/prisma.service';
import { OutboxStatus } from '@prisma/client';

export interface LiveMetricsDto {
  tenantId: string;
  source: 'REDIS_PRE_AGGREGATED' | 'CACHE_REBUILD_FALLBACK';
  cachedAt: string;
  summary: {
    totalTickets: number;
    openCount: number;
    assignedCount: number;
    inProgressCount: number;
    onHoldCount: number;
    resolvedCount: number;
    closedCount: number;
    breachedCount: number;
    atRiskCount: number;
  };
  priorities: {
    urgent: number;
    high: number;
    medium: number;
    low: number;
  };
}

export const METRIC_FIELDS = [
  'total_tickets',
  'open_count',
  'assigned_count',
  'in_progress_count',
  'on_hold_count',
  'resolved_count',
  'closed_count',
  'breached_count',
  'at_risk_count',
  'priority_urgent_count',
  'priority_high_count',
  'priority_medium_count',
  'priority_low_count',
] as const;
export type MetricField = (typeof METRIC_FIELDS)[number];
export type MetricDrift = Partial<Record<MetricField, { redis: number; db: number }>>;

export interface ReconcileResult {
  tenantId: string;
  status: 'IN_SYNC' | 'REPAIRED' | 'DEFERRED_IN_FLIGHT' | 'REBUILT_MISSING';
  drift: MetricDrift;
}

@Injectable()
export class AnalyticsMetricsService {
  private readonly logger = new Logger(AnalyticsMetricsService.name);

  constructor(
    @Inject(REDIS_CLIENT) private readonly redis: Redis,
    private readonly prisma: PrismaService,
    @Optional() private readonly eventEmitter?: EventEmitter2,
  ) {}

  public getRedisKey(tenantId: string): string {
    return `tenant:${tenantId}:metrics:live`;
  }

  /**
   * Atomically increments or decrements a single metric field in the tenant's Redis Hash.
   */
  async increment(tenantId: string, field: string, amount = 1): Promise<number> {
    const key = this.getRedisKey(tenantId);
    const result = await this.redis.hincrby(key, field, amount);
    this.eventEmitter?.emit('metrics.mutated', { tenantId, increments: { [field]: amount } });
    return result;
  }

  /**
   * Pipelined atomic HINCRBY operations for multi-counter mutations in a single roundtrip.
   */
  async incrementMultiple(tenantId: string, increments: Record<string, number>): Promise<void> {
    const key = this.getRedisKey(tenantId);
    const pipeline = this.redis.pipeline();

    for (const [field, delta] of Object.entries(increments)) {
      if (delta !== 0) {
        pipeline.hincrby(key, field, delta);
      }
    }

    await pipeline.exec();
    this.eventEmitter?.emit('metrics.mutated', { tenantId, increments });
  }

  /**
   * Reads pre-aggregated live metrics directly from Redis Hash in sub-5ms latency.
   * Returns null if key does not exist (cache miss).
   */
  async getLiveMetrics(tenantId: string): Promise<LiveMetricsDto | null> {
    const key = this.getRedisKey(tenantId);
    const raw = await this.redis.hgetall(key);

    if (!raw || Object.keys(raw).length === 0) {
      return null;
    }

    const parse = (field: string): number => Math.max(0, parseInt(raw[field] || '0', 10));

    return {
      tenantId,
      source: 'REDIS_PRE_AGGREGATED',
      cachedAt: new Date().toISOString(),
      summary: {
        totalTickets: parse('total_tickets'),
        openCount: parse('open_count'),
        assignedCount: parse('assigned_count'),
        inProgressCount: parse('in_progress_count'),
        onHoldCount: parse('on_hold_count'),
        resolvedCount: parse('resolved_count'),
        closedCount: parse('closed_count'),
        breachedCount: parse('breached_count'),
        atRiskCount: parse('at_risk_count'),
      },
      priorities: {
        urgent: parse('priority_urgent_count'),
        high: parse('priority_high_count'),
        medium: parse('priority_medium_count'),
        low: parse('priority_low_count'),
      },
    };
  }

  /**
   * Counts every tenant metric from PostgreSQL in ONE statement (one MVCC snapshot), so the numbers are
   * mutually consistent. This is the source of truth the Redis hash is reconciled against.
   */
  async computeDbMetrics(tenantId: string): Promise<Record<MetricField, number>> {
    const rows = await runInTenant(this.prisma, tenantId, () => this.prisma.$queryRaw<Record<MetricField, bigint | number>[]>`
      SELECT
        COUNT(*)                                                         AS total_tickets,
        COUNT(*) FILTER (WHERE status = 'OPEN')                          AS open_count,
        COUNT(*) FILTER (WHERE status = 'ASSIGNED')                      AS assigned_count,
        COUNT(*) FILTER (WHERE status = 'IN_PROGRESS')                   AS in_progress_count,
        COUNT(*) FILTER (WHERE status = 'ON_HOLD')                       AS on_hold_count,
        COUNT(*) FILTER (WHERE status = 'RESOLVED')                      AS resolved_count,
        COUNT(*) FILTER (WHERE status = 'CLOSED')                        AS closed_count,
        COUNT(*) FILTER (WHERE is_breached)                              AS breached_count,
        COUNT(*) FILTER (WHERE is_warning_sent AND status NOT IN ('RESOLVED', 'CLOSED')) AS at_risk_count,
        COUNT(*) FILTER (WHERE priority = 'URGENT')                      AS priority_urgent_count,
        COUNT(*) FILTER (WHERE priority = 'HIGH')                        AS priority_high_count,
        COUNT(*) FILTER (WHERE priority = 'MEDIUM')                      AS priority_medium_count,
        COUNT(*) FILTER (WHERE priority = 'LOW')                         AS priority_low_count
      FROM tickets
      WHERE tenant_id = ${tenantId}::uuid;
    `);
    const row = rows[0];
    const out = {} as Record<MetricField, number>;
    for (const f of METRIC_FIELDS) out[f] = Number(row?.[f] ?? 0);
    return out;
  }

  private countUnrelayed(tenantId: string): Promise<number> {
    return runInTenant(this.prisma, tenantId, () =>
      this.prisma.outboxEvent.count({
        where: { tenantId, status: { in: [OutboxStatus.PENDING, OutboxStatus.PROCESSING] } },
      }),
    );
  }

  /** Compares the raw (unclamped) Redis hash with PostgreSQL. Missing fields count as 0. */
  async detectDrift(tenantId: string): Promise<MetricDrift> {
    const [raw, db] = await Promise.all([
      this.redis.hgetall(this.getRedisKey(tenantId)),
      this.computeDbMetrics(tenantId),
    ]);
    const drift: MetricDrift = {};
    for (const f of METRIC_FIELDS) {
      const redisVal = parseInt(raw?.[f] ?? '0', 10) || 0;
      if (redisVal !== db[f]) drift[f] = { redis: redisVal, db: db[f] };
    }
    return drift;
  }

  /**
   * Heals drift between the HINCRBY-maintained Redis hash and PostgreSQL.
   *
   * Incremental counters can be applied twice, lost, or skipped, so this periodically recounts. Two guards
   * keep the repair from racing with in-flight events (which would itself introduce drift):
   *  1. skip while the tenant still has unrelayed outbox events (their deltas have not been applied yet);
   *  2. require the drift to persist after a short grace period before overwriting.
   */
  async reconcileTenant(
    tenantId: string,
    opts: { graceMs?: number } = {},
  ): Promise<ReconcileResult> {
    const graceMs = opts.graceMs ?? 1500;

    const exists = await this.redis.exists(this.getRedisKey(tenantId));
    if (!exists) {
      await this.rebuildLiveMetrics(tenantId);
      return { tenantId, status: 'REBUILT_MISSING', drift: {} };
    }

    const first = await this.detectDrift(tenantId);
    if (Object.keys(first).length === 0) {
      return { tenantId, status: 'IN_SYNC', drift: {} };
    }

    const inFlight = await this.countUnrelayed(tenantId);
    if (inFlight > 0) {
      return { tenantId, status: 'DEFERRED_IN_FLIGHT', drift: first };
    }

    if (graceMs > 0) await new Promise((r) => setTimeout(r, graceMs));
    const second = await this.detectDrift(tenantId);
    if (Object.keys(second).length === 0) {
      return { tenantId, status: 'IN_SYNC', drift: {} }; // transient: events were just being applied
    }
    const stillPending = await this.countUnrelayed(tenantId);
    if (stillPending > 0) {
      return { tenantId, status: 'DEFERRED_IN_FLIGHT', drift: second };
    }

    await this.rebuildLiveMetrics(tenantId);
    this.logger.warn(
      `[MetricsReconcile] Repaired drift for tenant ${tenantId}: ${JSON.stringify(second)}`,
    );
    return { tenantId, status: 'REPAIRED', drift: second };
  }

  /**
   * Cache-rebuild fallback service when Redis key misses.
   * Scans PostgreSQL within tenant boundary, populates Redis Hash, and returns fresh metrics.
   */
  async rebuildLiveMetrics(tenantId: string): Promise<LiveMetricsDto> {
    this.logger.log(`Rebuilding live pre-aggregated Redis metrics for tenant ${tenantId}`);

    const m = await this.computeDbMetrics(tenantId);
    const totalTickets = m.total_tickets;
    const openCount = m.open_count;
    const assignedCount = m.assigned_count;
    const inProgressCount = m.in_progress_count;
    const onHoldCount = m.on_hold_count;
    const resolvedCount = m.resolved_count;
    const closedCount = m.closed_count;
    const breachedCount = m.breached_count;
    const atRiskCount = m.at_risk_count;
    const urgentCount = m.priority_urgent_count;
    const highCount = m.priority_high_count;
    const mediumCount = m.priority_medium_count;
    const lowCount = m.priority_low_count;

    const hashPayload: Record<string, string> = {
      total_tickets: totalTickets.toString(),
      open_count: openCount.toString(),
      assigned_count: assignedCount.toString(),
      in_progress_count: inProgressCount.toString(),
      on_hold_count: onHoldCount.toString(),
      resolved_count: resolvedCount.toString(),
      closed_count: closedCount.toString(),
      breached_count: breachedCount.toString(),
      at_risk_count: atRiskCount.toString(),
      priority_urgent_count: urgentCount.toString(),
      priority_high_count: highCount.toString(),
      priority_medium_count: mediumCount.toString(),
      priority_low_count: lowCount.toString(),
      last_rebuilt_at: new Date().toISOString(),
    };

    const key = this.getRedisKey(tenantId);
    // Atomic write (MULTI): readers never see a half-rebuilt hash. TTL prevents stale orphan accumulation.
    await this.redis.multi().hset(key, hashPayload).expire(key, 7 * 24 * 3600).exec();

    return {
      tenantId,
      source: 'CACHE_REBUILD_FALLBACK',
      cachedAt: new Date().toISOString(),
      summary: {
        totalTickets,
        openCount,
        assignedCount,
        inProgressCount,
        onHoldCount,
        resolvedCount,
        closedCount,
        breachedCount,
        atRiskCount,
      },
      priorities: {
        urgent: urgentCount,
        high: highCount,
        medium: mediumCount,
        low: lowCount,
      },
    };
  }
}
