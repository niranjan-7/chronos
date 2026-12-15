import { ServiceUnavailableException } from '@nestjs/common';
import { AppController } from './app.controller';

describe('AppController health', () => {
  const make = (db: boolean, redis: () => Promise<string>) =>
    new AppController({ isHealthy: jest.fn().mockResolvedValue(db) } as any, { ping: jest.fn(redis) } as any);

  it('is UP only when PostgreSQL and Redis both answer', async () => {
    const res = await make(true, async () => 'PONG').health();
    expect(res.status).toBe('UP');
    expect(res.services).toMatchObject({ database: 'HEALTHY', redis: 'HEALTHY', engine: 'HEALTHY' });
  });

  it('is DEGRADED (still 200) when Redis is down', async () => {
    const res = await make(true, async () => {
      throw new Error('ECONNREFUSED');
    }).health();
    expect(res.status).toBe('DEGRADED');
    expect(res.services).toMatchObject({ database: 'HEALTHY', redis: 'DOWN' });
  });

  it('is DEGRADED when Redis never answers (a disconnected client queues commands forever)', async () => {
    jest.useFakeTimers();
    try {
      const pending = make(true, () => new Promise<string>(() => undefined)).health();
      await jest.advanceTimersByTimeAsync(2000);
      expect((await pending).status).toBe('DEGRADED');
    } finally {
      jest.useRealTimers();
    }
  });

  it('is DOWN with HTTP 503 and the same body when PostgreSQL is unreachable', async () => {
    const attempt = make(false, async () => 'PONG').health();
    await expect(attempt).rejects.toBeInstanceOf(ServiceUnavailableException);
    await attempt.catch((e: ServiceUnavailableException) => {
      expect(e.getStatus()).toBe(503);
      expect(e.getResponse()).toMatchObject({ status: 'DOWN', services: { database: 'DOWN', redis: 'HEALTHY' } });
    });
  });
});
