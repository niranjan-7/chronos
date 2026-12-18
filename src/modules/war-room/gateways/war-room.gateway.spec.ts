import { Test, TestingModule } from '@nestjs/testing';
import { ConfigService } from '@nestjs/config';
import { AuthService } from '../../auth/auth.service';
import { WarRoomGateway } from './war-room.gateway';
import * as jwt from 'jsonwebtoken';

describe('WarRoomGateway (Real-Time Multi-Tenant Telemetry Gateway)', () => {
  let gateway: WarRoomGateway;
  const mockJwtSecret = 'unit-test-secret-that-is-at-least-32-chars-long';
  let auth: AuthService;
  // what the database says about the connecting user (the gateway trusts this, not the token)
  let dbUser: { isActive: boolean; tokenVersion: number; role: string } | null = null;
  const tenantId = '11111111-1111-1111-1111-111111111111';
  const userId = 'user-agent-99';

  let mockServer: any;
  let mockSocket: any;

  beforeEach(async () => {
    jest.useFakeTimers();
    dbUser = { isActive: true, tokenVersion: 0, role: 'AGENT' };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        WarRoomGateway,
        { provide: AuthService, useFactory: () => { const a = new AuthService({ get: (k: string) => (k === 'JWT_SECRET' ? mockJwtSecret : undefined) } as any, { user: { findFirst: jest.fn(async () => dbUser) } } as any); a.onModuleInit(); return a; } },
        {
          provide: ConfigService,
          useValue: {
            get: jest.fn((key: string, defaultValue?: any) => {
              if (key === 'JWT_SECRET') return mockJwtSecret;
              return defaultValue;
            }),
          },
        },
      ],
    }).compile();

    gateway = module.get<WarRoomGateway>(WarRoomGateway);
    auth = module.get(AuthService);

    mockServer = {
      to: jest.fn().mockReturnThis(),
      emit: jest.fn(),
    };
    gateway.server = mockServer as any;

    mockSocket = {
      id: 'socket-test-123',
      handshake: {
        auth: {},
        headers: {},
        query: {},
      },
      data: {},
      join: jest.fn(),
      emit: jest.fn(),
      disconnect: jest.fn(),
    };
  });

  afterEach(() => {
    gateway.flushAllMetrics();
    jest.useRealTimers();
    jest.clearAllMocks();
  });

  describe('Multi-Tenant Handshake Authentication & Room Isolation', () => {
    it('should authenticate client with valid JWT in handshake.auth.token and join tenant & agent rooms', async () => {
      const token = auth.sign({ tenantId, userId, role: 'AGENT' }).token;
      mockSocket.handshake.auth.token = token;

      await gateway.handleConnection(mockSocket);

      expect(mockSocket.join).toHaveBeenCalledWith(`tenant:${tenantId}:war-room`);
      expect(mockSocket.join).toHaveBeenCalledWith(`tenant:${tenantId}:agent:${userId}`);
      expect(mockSocket.data.tenantId).toBe(tenantId);
      expect(mockSocket.data.userId).toBe(userId);
      expect(mockSocket.data.role).toBe('AGENT');
      expect(mockSocket.emit).toHaveBeenCalledWith(
        'authenticated',
        expect.objectContaining({
          status: 'CONNECTED',
          tenantId,
          userId,
        }),
      );
      expect(mockSocket.disconnect).not.toHaveBeenCalled();
    });

    it('should authenticate client when token is in authorization header', async () => {
      dbUser = { isActive: true, tokenVersion: 0, role: 'DISPATCHER' };
      const token = auth.sign({ tenantId, userId, role: 'DISPATCHER' }).token;
      mockSocket.handshake.headers['authorization'] = `Bearer ${token}`;

      await gateway.handleConnection(mockSocket);

      expect(mockSocket.join).toHaveBeenCalledWith(`tenant:${tenantId}:war-room`);
      expect(mockSocket.join).toHaveBeenCalledWith(`tenant:${tenantId}:agent:${userId}`);
      expect(mockSocket.data.role).toBe('DISPATCHER');
      expect(mockSocket.disconnect).not.toHaveBeenCalled();
    });

    it('should reject a token supplied only via query params (leaks into logs)', async () => {
      const token = auth.sign({ tenantId, userId, role: 'ADMIN' }).token;
      mockSocket.handshake.query.token = token;

      await gateway.handleConnection(mockSocket);

      expect(mockSocket.disconnect).toHaveBeenCalledWith(true);
      expect(mockSocket.join).not.toHaveBeenCalled();
    });

    it('should reject and disconnect client if token is missing', async () => {
      await gateway.handleConnection(mockSocket);

      expect(mockSocket.emit).toHaveBeenCalledWith(
        'error',
        expect.objectContaining({
          message: expect.stringContaining('Authentication required'),
        }),
      );
      expect(mockSocket.disconnect).toHaveBeenCalledWith(true);
      expect(mockSocket.join).not.toHaveBeenCalled();
    });

    it('should reject and disconnect client if token is invalid or expired', async () => {
      mockSocket.handshake.auth.token = 'invalid.jwt.token';

      await gateway.handleConnection(mockSocket);

      expect(mockSocket.emit).toHaveBeenCalledWith(
        'error',
        expect.objectContaining({
          message: expect.stringContaining('Unauthorized'),
        }),
      );
      expect(mockSocket.disconnect).toHaveBeenCalledWith(true);
      expect(mockSocket.join).not.toHaveBeenCalled();
    });

    it('should reject a validly signed token whose user was deactivated', async () => {
      dbUser = { isActive: false, tokenVersion: 0, role: 'AGENT' };
      mockSocket.handshake.auth.token = auth.sign({ tenantId, userId, role: 'AGENT' }).token;

      await gateway.handleConnection(mockSocket);

      expect(mockSocket.disconnect).toHaveBeenCalledWith(true);
      expect(mockSocket.join).not.toHaveBeenCalled();
    });

    it('should reject a token issued before the last password change (token version mismatch)', async () => {
      dbUser = { isActive: true, tokenVersion: 3, role: 'AGENT' };
      mockSocket.handshake.auth.token = auth.sign({ tenantId, userId, role: 'AGENT', tokenVersion: 2 }).token;

      await gateway.handleConnection(mockSocket);

      expect(mockSocket.disconnect).toHaveBeenCalledWith(true);
      expect(mockSocket.join).not.toHaveBeenCalled();
    });

    it('should reject a token whose user no longer exists', async () => {
      dbUser = null;
      mockSocket.handshake.auth.token = auth.sign({ tenantId, userId, role: 'AGENT' }).token;

      await gateway.handleConnection(mockSocket);

      expect(mockSocket.disconnect).toHaveBeenCalledWith(true);
    });

    it('should reject token that lacks tenantId claim', async () => {
      const token = jwt.sign({ sub: userId }, mockJwtSecret, { issuer: 'chronos', audience: 'chronos-api' });
      mockSocket.handshake.auth.token = token;

      await gateway.handleConnection(mockSocket);

      expect(mockSocket.disconnect).toHaveBeenCalledWith(true);
    });
  });

  describe('Event-Driven Broadcasts', () => {
    it('should broadcast SLA warning to tenant war-room', () => {
      gateway.broadcastSlaAlert(tenantId, {
        ticketId: 'tck-1',
        ticketNumber: 'TCK-1001',
        priority: 'URGENT',
        status: 'IN_PROGRESS',
        type: 'WARNING',
        warningAt: '2026-10-27T10:00:00.000Z',
      });

      expect(mockServer.to).toHaveBeenCalledWith(`tenant:${tenantId}:war-room`);
      expect(mockServer.emit).toHaveBeenCalledWith(
        'sla.warning',
        expect.objectContaining({
          event: 'sla.warning',
          ticketId: 'tck-1',
          ticketNumber: 'TCK-1001',
          priority: 'URGENT',
        }),
      );
    });

    it('should broadcast SLA breach to tenant war-room', () => {
      gateway.broadcastSlaAlert(tenantId, {
        ticketId: 'tck-2',
        ticketNumber: 'TCK-1002',
        priority: 'CRITICAL',
        status: 'OPEN',
        type: 'BREACH',
        breachedAt: '2026-10-27T10:30:00.000Z',
      });

      expect(mockServer.to).toHaveBeenCalledWith(`tenant:${tenantId}:war-room`);
      expect(mockServer.emit).toHaveBeenCalledWith(
        'sla.breach',
        expect.objectContaining({
          event: 'sla.breach',
          ticketId: 'tck-2',
          ticketNumber: 'TCK-1002',
        }),
      );
    });

    it('should broadcast personal agent assignment to agent room', () => {
      gateway.broadcastAgentAssignment(tenantId, 'agent-42', {
        ticketId: 'tck-3',
        ticketNumber: 'TCK-1003',
        priority: 'HIGH',
        requiredSkills: ['voice_webrtc'],
        assignedAt: '2026-10-27T11:00:00.000Z',
      });

      expect(mockServer.to).toHaveBeenCalledWith(`tenant:${tenantId}:agent:agent-42`);
      expect(mockServer.emit).toHaveBeenCalledWith(
        'ticket.assigned',
        expect.objectContaining({
          event: 'ticket.assigned',
          ticketId: 'tck-3',
          ticketNumber: 'TCK-1003',
          agentId: 'agent-42',
          requiredSkills: ['voice_webrtc'],
        }),
      );
    });
  });

  describe('Debounced / Throttled Metrics Broadcast (250ms Rate-Limit)', () => {
    it('should broadcast initial metrics delta immediately', () => {
      gateway.queueMetricsDelta(tenantId, { openCount: 1, totalTickets: 1 });

      expect(mockServer.to).toHaveBeenCalledWith(`tenant:${tenantId}:war-room`);
      expect(mockServer.emit).toHaveBeenCalledWith(
        'metrics.updated',
        expect.objectContaining({
          tenantId,
          delta: expect.objectContaining({ openCount: 1, totalTickets: 1 }),
        }),
      );
    });

    it('should accumulate rapid metrics changes and debounce into a single broadcast after 250ms', () => {
      // First event triggers immediate broadcast
      gateway.queueMetricsDelta(tenantId, { openCount: 1, totalTickets: 1 });
      expect(mockServer.emit).toHaveBeenCalledTimes(1);

      // Subsequent 3 rapid bursts within 250ms
      gateway.queueMetricsDelta(tenantId, { openCount: 2, breachedCount: 1 });
      gateway.queueMetricsDelta(tenantId, { openCount: -1, atRiskCount: 3 });
      gateway.queueMetricsDelta(tenantId, { totalTickets: 2 });

      // Shouldn't have broadcasted again yet
      expect(mockServer.emit).toHaveBeenCalledTimes(1);

      // Advance clock past 250ms debounce window
      jest.advanceTimersByTime(260);

      // Now exactly second broadcast should have occurred with merged deltas:
      // openCount: 2 + (-1) = 1
      // breachedCount: 1
      // atRiskCount: 3
      // totalTickets: 2
      expect(mockServer.emit).toHaveBeenCalledTimes(2);
      expect(mockServer.emit).toHaveBeenLastCalledWith(
        'metrics.updated',
        expect.objectContaining({
          tenantId,
          delta: expect.objectContaining({
            openCount: 1,
            breachedCount: 1,
            atRiskCount: 3,
            totalTickets: 2,
          }),
        }),
      );
    });

    it('should flush all metrics cleanly during gateway teardown', () => {
      gateway.queueMetricsDelta(tenantId, { openCount: 1 });
      gateway.queueMetricsDelta(tenantId, { openCount: 5 }); // Queued in debounce timer

      gateway.flushAllMetrics();

      expect(mockServer.emit).toHaveBeenCalledTimes(2);
    });
  });
});

describe('WarRoomGateway latency ping', () => {
  it('answers the client\'s ping with a timestamp so the UI can measure a real round trip', () => {
    const gateway = new WarRoomGateway({ verify: jest.fn(), authenticate: jest.fn() } as any);
    const before = Date.now();
    const reply = gateway.handlePing();
    expect(reply.pong).toBeGreaterThanOrEqual(before);
    expect(reply.pong).toBeLessThanOrEqual(Date.now());
  });

  it('is registered as the `ping` message handler', () => {
    // @SubscribeMessage('ping') stores the message name under the 'message' metadata key
    expect(Reflect.getMetadata('message', WarRoomGateway.prototype.handlePing)).toBe('ping');
  });
});
