import * as http from 'http';
import { AddressInfo } from 'net';
import Redis from 'ioredis';
import { AsyncLocalStorage } from 'async_hooks';
import { ClsService } from 'nestjs-cls';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { ConfigService } from '@nestjs/config';
import { Queue } from 'bullmq';
import { BadRequestException } from '@nestjs/common';
import { PrismaService } from '../src/common/database/prisma.service';
import { AppClsStore } from '../src/common/context/app-cls.store';
import { WebhookCryptoService } from '../src/modules/webhooks/services/webhook-crypto.service';
import { CircuitBreakerService } from '../src/modules/webhooks/services/circuit-breaker.service';
import { WebhookDispatcherService } from '../src/modules/webhooks/services/webhook-dispatcher.service';
import { WebhookProcessor } from '../src/modules/webhooks/processors/webhook.processor';
import { WEBHOOK_DISPATCHER_QUEUE } from '../src/modules/webhooks/constants/webhook.constants';

describe('Webhook SSRF protection (registration and delivery)', () => {
  let prisma: PrismaService;
  let redis: Redis;
  let queue: Queue;
  let dispatcher: WebhookDispatcherService;
  let processor: WebhookProcessor;
  let tenantId: string;
  let server: http.Server;
  let serverHits: string[];
  let base: string;

  const redisOpts = {
    host: process.env.REDIS_HOST || 'localhost',
    port: parseInt(process.env.REDIS_PORT || '6379', 10),
    password: process.env.REDIS_PASSWORD || 'redis_secret',
  };

  beforeAll(async () => {
    delete process.env.WEBHOOK_ALLOW_PRIVATE_NETWORKS; // exercise the real, protected behaviour
    prisma = new PrismaService();
    await prisma.$connect();
    redis = new Redis(redisOpts);
    queue = new Queue(WEBHOOK_DISPATCHER_QUEUE, { connection: redisOpts });
    const crypto = new WebhookCryptoService(new ConfigService());
    const breaker = new CircuitBreakerService(redis, prisma, new EventEmitter2());
    dispatcher = new WebhookDispatcherService(queue as any, prisma, crypto, breaker);
    processor = new WebhookProcessor(prisma, crypto, breaker);
    void new ClsService<AppClsStore>(new AsyncLocalStorage());

    tenantId = (await prisma.tenant.create({ data: { name: 'ssrf', slug: `ssrf-${Date.now()}` } })).id;

    serverHits = [];
    server = http.createServer((req, res) => {
      serverHits.push(req.url ?? '');
      res.writeHead(200);
      res.end('ok');
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    server.close();
    await prisma.webhookDeliveryAttempt.deleteMany({ where: { tenantId } });
    await prisma.webhookEndpoint.deleteMany({ where: { tenantId } });
    await prisma.tenant.delete({ where: { id: tenantId } });
    await queue.obliterate({ force: true }).catch(() => undefined);
    await queue.close();
    await redis.quit();
    await prisma.$disconnect();
  });

  it.each([
    'http://169.254.169.254/latest/meta-data/iam/security-credentials/',
    'http://127.0.0.1:6379/',
    'http://localhost:5432/',
    'http://10.0.0.5/hook',
    'http://[::1]/hook',
    'http://2130706433/hook',
    'file:///etc/passwd',
  ])('refuses to register %s', async (url) => {
    await expect(dispatcher.createEndpoint(tenantId, { url } as any)).rejects.toBeInstanceOf(BadRequestException);
    await expect(dispatcher.createSubscription(tenantId, { url })).rejects.toBeInstanceOf(BadRequestException);
    expect(await prisma.webhookEndpoint.count({ where: { tenantId } })).toBe(0);
  });

  it('refuses to repoint an existing endpoint at an internal address', async () => {
    const ok = await dispatcher.createEndpoint(tenantId, { url: 'https://hooks.example.com/chronos' } as any);
    await expect(
      dispatcher.updateEndpoint(tenantId, ok.id, { url: 'http://169.254.169.254/' } as any),
    ).rejects.toBeInstanceOf(BadRequestException);
    const row = await prisma.webhookEndpoint.findUniqueOrThrow({ where: { id: ok.id } });
    expect(row.url).toBe('https://hooks.example.com/chronos');
  });

  it('dead-letters a delivery to an internal address immediately without any connection', async () => {
    // simulates a row created before the guard existed (or DNS that later pointed inward)
    const endpoint = await prisma.webhookEndpoint.create({
      data: { tenantId, url: `${base}/steal`, signingSecret: 'x', subscribedEvents: ['*'], isActive: true },
    });
    const deliveryId = '11111111-1111-4111-8111-111111111111';
    await prisma.webhookDeliveryAttempt.create({
      data: {
        id: deliveryId, tenantId, endpointId: endpoint.id, event: 'sla.breach', payload: {},
        attemptNumber: 0, status: 'PENDING_RETRY',
      } as any,
    });
    const crypto = new WebhookCryptoService(new ConfigService());
    const job: any = {
      attemptsMade: 0,
      opts: { attempts: 5 },
      data: {
        deliveryId, endpointId: endpoint.id, tenantId, url: `${base}/steal`,
        secret: crypto.encryptSecret('s3cret'), event: 'sla.breach', payload: { a: 1 },
      },
    };

    await expect(processor.process(job)).rejects.toThrow(/Blocked webhook destination/);

    expect(serverHits).toEqual([]); // nothing reached the internal server
    const attempt = await prisma.webhookDeliveryAttempt.findUniqueOrThrow({ where: { id: deliveryId } });
    expect(attempt.status).toBe('DEAD_LETTER');
    expect(attempt.errorMessage).toMatch(/not allowed|private|loopback|blocked/i);
  });
});
