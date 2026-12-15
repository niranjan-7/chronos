import { Inject, Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import Redis from 'ioredis';
import { REDIS_CLIENT } from '../../../common/database/redis.provider';
import { PrismaService, runAsSystem } from '../../../common/database/prisma.service';
import { AnalyticsMetricsService } from './analytics-metrics.service';

const LOCK_KEY = 'chronos:metrics-reconcile:lock';

/**
 * Periodically reconciles every active tenant's live Redis metrics against PostgreSQL.
 * A Redis lock (SET NX PX) makes only one API replica run a sweep at a time.
 * Interval: METRICS_RECONCILE_MS (default 300000; 0 disables; disabled under NODE_ENV=test).
 */
@Injectable()
export class MetricsReconcilerService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(MetricsReconcilerService.name);
  private timer?: NodeJS.Timeout;
  private running = false;

  constructor(
    private readonly metrics: AnalyticsMetricsService,
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
    @Inject(REDIS_CLIENT) private readonly redis: Redis,
  ) {}

  onModuleInit(): void {
    const ms = Number(this.config.get('METRICS_RECONCILE_MS') ?? 300_000);
    if (!ms || this.config.get('NODE_ENV') === 'test') return;
    this.timer = setInterval(() => void this.sweep(ms), ms);
    this.timer.unref();
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
  }

  async sweep(intervalMs = 300_000): Promise<{ checked: number; repaired: number } | null> {
    if (this.running) return null;
    this.running = true;
    try {
      const got = await this.redis.set(LOCK_KEY, String(process.pid), 'PX', Math.max(intervalMs, 30_000), 'NX');
      if (got !== 'OK') return null; // another replica is sweeping
      const tenants = await runAsSystem(this.prisma, () =>
        this.prisma.tenant.findMany({ where: { status: 'ACTIVE' }, select: { id: true } }),
      );
      let repaired = 0;
      for (const t of tenants) {
        try {
          const r = await this.metrics.reconcileTenant(t.id);
          if (r.status === 'REPAIRED') repaired++;
        } catch (err: any) {
          this.logger.warn(`Reconcile failed for tenant ${t.id}: ${err.message}`);
        }
      }
      this.logger.debug(`Metrics reconcile sweep: ${tenants.length} tenants, ${repaired} repaired`);
      return { checked: tenants.length, repaired };
    } finally {
      this.running = false;
    }
  }
}
