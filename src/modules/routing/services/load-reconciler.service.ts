import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { RoutingService } from '../routing.service';

/**
 * Periodically resyncs every agent's Redis load counter from PostgreSQL, healing drift caused by
 * crashes between a Redis claim and its database commit. Interval: ROUTING_LOAD_RECONCILE_MS
 * (default 30000; 0 disables, and it is disabled under NODE_ENV=test).
 */
@Injectable()
export class LoadReconcilerService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(LoadReconcilerService.name);
  private timer?: NodeJS.Timeout;
  private running = false;

  constructor(
    private readonly routing: RoutingService,
    private readonly config: ConfigService,
  ) {}

  onModuleInit(): void {
    const ms = Number(this.config.get('ROUTING_LOAD_RECONCILE_MS') ?? 30000);
    if (!ms || this.config.get('NODE_ENV') === 'test') return;
    this.timer = setInterval(() => void this.tick(), ms);
    this.timer.unref();
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
  }

  async tick(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      const n = await this.routing.reconcileAllAgentLoads();
      this.logger.debug(`Reconciled Redis load for ${n} agents`);
    } catch (err: any) {
      this.logger.warn(`Load reconcile failed: ${err.message}`);
    } finally {
      this.running = false;
    }
  }
}
