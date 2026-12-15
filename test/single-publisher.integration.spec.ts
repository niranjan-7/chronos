import { AsyncLocalStorage } from 'async_hooks';
import { ClsService } from 'nestjs-cls';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { AgentStatus, TicketPriority, TicketStatus, UserRole } from '@prisma/client';
import { PrismaService } from '../src/common/database/prisma.service';
import { AppClsStore } from '../src/common/context/app-cls.store';
import { TicketStateMachine } from '../src/modules/tickets/state-machine/ticket-state-machine';
import { TicketsRepository } from '../src/modules/tickets/repositories/tickets.repository';
import { TicketsService } from '../src/modules/tickets/tickets.service';
import { OutboxRelayService } from '../src/modules/outbox/services/outbox-relay.service';
import {
  TICKET_CREATED_EVENT,
  TICKET_TRANSITIONED_EVENT,
} from '../src/common/events/domain-event.constants';

/**
 * The outbox relay must be the ONLY publisher of ticket domain events. If TicketsService also emits them,
 * every listener (analytics counters, war-room, routing) sees each change twice.
 */
describe('Single publisher: one domain event per ticket change', () => {
  let prisma: PrismaService;
  let cls: ClsService<AppClsStore>;
  let service: TicketsService;
  let relay: OutboxRelayService;
  let tenantId: string;
  let agentId: string;
  const seen: { name: string; ticketId: string; to?: string }[] = [];

  const inTenant = <T>(fn: () => Promise<T>) => cls.runWith({ tenantId, isSystemOperation: true } as AppClsStore, fn);
  // Run the relay until every outbox row of this tenant is published (the relay re-schedules itself, so a
  // manual call can return early while an internal run is in flight).
  const drain = async () => {
    for (let i = 0; i < 100; i++) {
      await relay.processPendingEvents();
      const open = await prisma.outboxEvent.count({
        where: { tenantId, status: { in: ['PENDING', 'PROCESSING'] } },
      });
      if (open === 0) return;
      await new Promise((r) => setTimeout(r, 30));
    }
    throw new Error('outbox did not drain');
  };
  const countFor = (name: string, ticketId: string, to?: string) =>
    seen.filter((e) => e.name === name && e.ticketId === ticketId && (to === undefined || e.to === to)).length;

  beforeAll(async () => {
    prisma = new PrismaService();
    await prisma.$connect();
    cls = new ClsService<AppClsStore>(new AsyncLocalStorage());
    const emitter = new EventEmitter2();
    emitter.on(TICKET_TRANSITIONED_EVENT, (e: any) =>
      seen.push({ name: TICKET_TRANSITIONED_EVENT, ticketId: e.ticketId, to: e.newStatus }),
    );
    emitter.on(TICKET_CREATED_EVENT, (e: any) => seen.push({ name: TICKET_CREATED_EVENT, ticketId: e.ticketId }));

    const repo = new TicketsRepository(prisma, cls, new TicketStateMachine());
    service = new TicketsService(repo, prisma, emitter);
    relay = new OutboxRelayService(
      prisma,
      { get: () => undefined } as any,
      { addBulk: jest.fn().mockResolvedValue([]), getJob: jest.fn().mockResolvedValue(null) } as any,
      { resolvePolicyForTicket: jest.fn().mockResolvedValue({ id: null, version: 1, resolutionTimeMinutes: 60, responseTimeMinutes: 15 }) } as any,
      { calculateDeadlines: jest.fn().mockReturnValue({ warningDate: new Date(Date.now() + 2.88e6), breachDate: new Date(Date.now() + 3.6e6), warningDelayMs: 2.88e6, breachDelayMs: 3.6e6, businessDurationMs: 3.6e6 }) } as any,
      { getTenantCalendarContext: jest.fn().mockResolvedValue({ calendar: {}, holidays: [] }) } as any,
      emitter,
    );

    tenantId = (await prisma.tenant.create({ data: { name: 'sp', slug: `sp-${Date.now()}` } })).id;
    agentId = (
      await prisma.user.create({
        data: { tenantId, email: `sp-${Date.now()}@x.io`, name: 'A', role: UserRole.AGENT, status: AgentStatus.ONLINE, maxConcurrentTickets: 10 },
      })
    ).id;
  });

  afterAll(async () => {
    await relay.onModuleDestroy();
    await prisma.ticketAuditLog.deleteMany({ where: { tenantId } });
    await prisma.outboxEvent.deleteMany({ where: { tenantId } });
    await prisma.ticket.deleteMany({ where: { tenantId } });
    await prisma.tenant.delete({ where: { id: tenantId } });
    await prisma.$disconnect();
  });

  it('create: exactly one ticket.created', async () => {
    const t = await inTenant(() => service.createTicket({ title: 't', description: 'd', priority: TicketPriority.HIGH } as any));
    await drain();
    expect(countFor(TICKET_CREATED_EVENT, t.id)).toBe(1);
  });

  it('claim-next: exactly one transition to ASSIGNED', async () => {
    await prisma.ticket.updateMany({ where: { tenantId, status: TicketStatus.OPEN }, data: { status: TicketStatus.CLOSED } });
    await prisma.ticket.create({
      data: { tenantId, ticketNumber: `SP-${Date.now()}-1`, title: 't', description: 'd', status: TicketStatus.OPEN },
    });
    const res = await inTenant(() => service.claimNextTicket({ agentId }));
    expect(res.claimed).toBe(true);
    await drain();
    expect(countFor(TICKET_TRANSITIONED_EVENT, res.ticket!.id, TicketStatus.ASSIGNED)).toBe(1);
  });

  it('claim specific: exactly one transition to ASSIGNED', async () => {
    const t = await prisma.ticket.create({
      data: { tenantId, ticketNumber: `SP-${Date.now()}-2`, title: 't', description: 'd', status: TicketStatus.OPEN },
    });
    await inTenant(() => service.claimSpecificTicket(t.id, { agentId }));
    await drain();
    const rows = await prisma.outboxEvent.findMany({ where: { aggregateId: t.id } });
    expect(rows.map((r) => [r.eventType, r.status])).toEqual([['ticket.claimed', 'PUBLISHED']]);
    expect(countFor(TICKET_TRANSITIONED_EVENT, t.id, TicketStatus.ASSIGNED)).toBe(1);
  });

  it('status transition: exactly one transition event', async () => {
    const t = await prisma.ticket.create({
      data: { tenantId, ticketNumber: `SP-${Date.now()}-3`, title: 't', description: 'd', status: TicketStatus.ASSIGNED, assignedAgentId: agentId },
    });
    await inTenant(() => service.transitionTicket(t.id, { status: TicketStatus.IN_PROGRESS }));
    await drain();
    expect(countFor(TICKET_TRANSITIONED_EVENT, t.id, TicketStatus.IN_PROGRESS)).toBe(1);
  });
});
