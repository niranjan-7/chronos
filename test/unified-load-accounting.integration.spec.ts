import Redis from 'ioredis';
import { AsyncLocalStorage } from 'async_hooks';
import { ClsService } from 'nestjs-cls';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { AgentStatus, RoutingMode, TicketPriority, TicketStatus, UserRole } from '@prisma/client';
import { PrismaService } from '../src/common/database/prisma.service';
import { AppClsStore } from '../src/common/context/app-cls.store';
import { TicketStateMachine } from '../src/modules/tickets/state-machine/ticket-state-machine';
import { TicketsRepository } from '../src/modules/tickets/repositories/tickets.repository';
import { TicketsService } from '../src/modules/tickets/tickets.service';
import { RoutingRedisService } from '../src/modules/routing/services/routing-redis.service';
import { RoutingService } from '../src/modules/routing/routing.service';
import { RoutingEventListener } from '../src/modules/routing/listeners/routing-event.listener';
import { OutboxRelayService } from '../src/modules/outbox/services/outbox-relay.service';
import { TICKET_TRANSITIONED_EVENT } from '../src/common/events/domain-event.constants';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('Unified Redis load accounting across pull-claim and auto-push paths', () => {
  let prisma: PrismaService;
  let redis: Redis;
  let cls: ClsService<AppClsStore>;
  let ticketsService: TicketsService;
  let redisSvc: RoutingRedisService;
  let routing: RoutingService;
  let relay: OutboxRelayService;

  let tenantId: string;
  let agentId: string;
  let seq = 0;

  const inTenant = <T>(fn: () => Promise<T>) =>
    cls.runWith({ tenantId, isSystemOperation: true } as AppClsStore, fn);

  const newTicket = async (priority: TicketPriority = TicketPriority.MEDIUM, mode: RoutingMode = RoutingMode.PULL_QUEUE) =>
    prisma.ticket.create({
      data: {
        tenantId,
        ticketNumber: `ULA-${Date.now()}-${++seq}`,
        title: 't',
        description: 'd',
        priority,
        routingMode: mode,
        requiredSkills: mode === RoutingMode.AUTO_PUSH ? ['billing'] : [],
      },
    });

  // The outbox relay is the single publisher of ticket events, so let it publish before checking Redis.
  const settleOutbox = async () => {
    for (let i = 0; i < 100; i++) {
      await relay.processPendingEvents();
      const open = await prisma.outboxEvent.count({ where: { tenantId, status: { in: ['PENDING', 'PROCESSING'] } } });
      if (open === 0) return;
      await sleep(30);
    }
    throw new Error('outbox did not drain');
  };

  const waitForLoad = async (expected: number) => {
    await settleOutbox();
    for (let i = 0; i < 40; i++) {
      if ((await redisSvc.getAgentActiveLoad(tenantId, agentId)) === expected) return;
      await sleep(50);
    }
    expect(await redisSvc.getAgentActiveLoad(tenantId, agentId)).toBe(expected);
  };

  beforeAll(async () => {
    prisma = new PrismaService();
    await prisma.$connect();
    redis = new Redis({
      host: process.env.REDIS_HOST || 'localhost',
      port: parseInt(process.env.REDIS_PORT || '6379', 10),
      password: process.env.REDIS_PASSWORD || 'redis_secret',
    });

    cls = new ClsService<AppClsStore>(new AsyncLocalStorage());
    const repo = new TicketsRepository(prisma, cls, new TicketStateMachine());
    const emitter = new EventEmitter2();
    ticketsService = new TicketsService(repo, prisma, emitter);
    redisSvc = new RoutingRedisService(redis);
    routing = new RoutingService(prisma, repo, cls, redisSvc);
    const listener = new RoutingEventListener(routing, prisma);
    emitter.on(TICKET_TRANSITIONED_EVENT, (e) => listener.handleTicketTransitioned(e));
    relay = new OutboxRelayService(
      prisma,
      { get: () => undefined } as any,
      { addBulk: jest.fn().mockResolvedValue([]), getJob: jest.fn().mockResolvedValue(null) } as any,
      { resolvePolicyForTicket: jest.fn().mockResolvedValue(null) } as any,
      { calculateElapsedBusinessMs: jest.fn().mockReturnValue(0), calculateDeadlines: jest.fn() } as any,
      { getTenantCalendarContext: jest.fn().mockResolvedValue({ calendar: {}, holidays: [] }) } as any,
      emitter,
    );

    const tenant = await prisma.tenant.create({ data: { name: 'ULA', slug: `ula-${Date.now()}` } });
    tenantId = tenant.id;
    const agent = await prisma.user.create({
      data: {
        tenantId,
        email: `ula-${Date.now()}@chronos.io`,
        name: 'ULA Agent',
        role: UserRole.AGENT,
        status: AgentStatus.ONLINE,
        maxConcurrentTickets: 2,
      },
    });
    agentId = agent.id;
    await routing.registerAgentSkills(tenantId, agentId, [{ skill: 'billing', proficiency: 5 }], 2);
  });

  afterAll(async () => {
    await relay.onModuleDestroy();
    const keys = await redis.keys(`tenant:${tenantId}:*`);
    if (keys.length) await redis.del(...keys);
    await prisma.ticketAuditLog.deleteMany({ where: { tenantId } });
    await prisma.outboxEvent.deleteMany({ where: { tenantId } });
    await prisma.tenant.delete({ where: { id: tenantId } });
    await redis.quit();
    await prisma.$disconnect();
  });

  it('pull claims raise Redis load and remove the agent from the ZSET at capacity', async () => {
    await newTicket();
    await newTicket();
    await newTicket();

    const first = await inTenant(() => ticketsService.claimNextTicket({ agentId }));
    expect(first.claimed).toBe(true);
    await waitForLoad(1);
    expect(await redisSvc.getAgentSkillScore(tenantId, 'billing', agentId)).toBe(525);

    const second = await inTenant(() => ticketsService.claimNextTicket({ agentId }));
    expect(second.claimed).toBe(true);
    await waitForLoad(2);
    expect(await redisSvc.getAgentSkillScore(tenantId, 'billing', agentId)).toBeNull();
  });

  it('refuses a pull claim beyond max concurrent tickets', async () => {
    const third = await inTenant(() => ticketsService.claimNextTicket({ agentId }));
    expect(third.claimed).toBe(false);
    expect(third.message).toMatch(/capacity/i);
  });

  it('auto-push sees pull-claimed load and sends the ticket to overflow instead of overbooking', async () => {
    const t = await newTicket(TicketPriority.HIGH, RoutingMode.AUTO_PUSH);
    const res = await routing.autoRouteTicket(tenantId, t.id, ['billing']);
    expect(res.routed).toBe(false);
    expect(res.reason).toBe('CAPACITY_EXCEEDED_OVERFLOW');
    expect(await redisSvc.getAgentActiveLoad(tenantId, agentId)).toBe(2);
  });

  it('hold frees capacity and resume takes it back (no drift)', async () => {
    const mine = await prisma.ticket.findMany({ where: { tenantId, assignedAgentId: agentId } });
    const t = mine[0];
    await inTenant(() => ticketsService.transitionTicket(t.id, { status: TicketStatus.IN_PROGRESS }));
    await inTenant(() => ticketsService.transitionTicket(t.id, { status: TicketStatus.ON_HOLD }));
    await waitForLoad(1);
    await inTenant(() => ticketsService.transitionTicket(t.id, { status: TicketStatus.IN_PROGRESS }));
    await waitForLoad(2);
  });

  it('a stray Redis counter is healed from PostgreSQL by the reconciler', async () => {
    await redis.set(`tenant:${tenantId}:agent:${agentId}:load`, '99');
    await routing.reconcileAllAgentLoads();
    expect(await redisSvc.getAgentActiveLoad(tenantId, agentId)).toBe(2);
  });

  it('parallel pull claims by one agent never exceed max capacity', async () => {
    // free both slots, then race 6 claims for 2 slots
    await prisma.ticket.updateMany({
      where: { tenantId, assignedAgentId: agentId },
      data: { status: TicketStatus.RESOLVED },
    });
    await routing.reconcileAgentLoad(tenantId, agentId);
    await prisma.ticket.updateMany({ where: { tenantId, status: TicketStatus.OPEN }, data: { status: TicketStatus.CLOSED } });
    for (let i = 0; i < 6; i++) await newTicket();

    const results = await Promise.all(
      Array.from({ length: 6 }, () => inTenant(() => ticketsService.claimNextTicket({ agentId }))),
    );
    expect(results.filter((r) => r.claimed).length).toBe(2);
    const active = await prisma.ticket.count({
      where: { tenantId, assignedAgentId: agentId, status: { in: [TicketStatus.ASSIGNED, TicketStatus.IN_PROGRESS] } },
    });
    expect(active).toBe(2);
  });
});
