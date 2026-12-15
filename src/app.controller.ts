import { Controller, Get, Inject, ServiceUnavailableException } from '@nestjs/common';
import Redis from 'ioredis';
import { Public } from './common/decorators/public.decorator';
import { PrismaService } from './common/database/prisma.service';
import { REDIS_CLIENT } from './common/database/redis.provider';

const REDIS_PING_TIMEOUT_MS = 1500;

export type HealthStatus = 'UP' | 'DEGRADED' | 'DOWN';

@Controller('health')
export class AppController {
  constructor(
    private readonly prisma: PrismaService,
    @Inject(REDIS_CLIENT) private readonly redis: Redis,
  ) {}

  /**
   * Readiness: UP when PostgreSQL and Redis both answer; DEGRADED (200) when only Redis is down, since the API
   * can still serve reads while queues, SLA timers and live metrics are unavailable; DOWN (503) when PostgreSQL
   * is unreachable. Load balancers key off the status code, the UI off the body.
   */
  @Get()
  @Public()
  async health() {
    const [dbHealthy, redisHealthy] = await Promise.all([this.prisma.isHealthy(), this.pingRedis()]);
    const status: HealthStatus = !dbHealthy ? 'DOWN' : !redisHealthy ? 'DEGRADED' : 'UP';
    const body = {
      status,
      timestamp: new Date().toISOString(),
      services: {
        database: dbHealthy ? 'HEALTHY' : 'DOWN',
        redis: redisHealthy ? 'HEALTHY' : 'DOWN',
        engine: 'HEALTHY', // this process is answering
      },
    };
    if (status === 'DOWN') throw new ServiceUnavailableException(body);
    return body;
  }

  /** A disconnected ioredis client queues commands forever, so the ping must be raced against a timeout. */
  private async pingRedis(): Promise<boolean> {
    let timer: NodeJS.Timeout | undefined;
    try {
      const reply = await Promise.race([
        this.redis.ping(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error('redis ping timeout')), REDIS_PING_TIMEOUT_MS);
        }),
      ]);
      return reply === 'PONG';
    } catch {
      return false;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
}
