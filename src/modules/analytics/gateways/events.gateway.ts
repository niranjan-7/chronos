import {
  Logger,
} from '@nestjs/common';
import {
  OnGatewayConnection,
  OnGatewayDisconnect,
  WebSocketGateway,
  WebSocketServer,
} from '@nestjs/websockets';
import { Server, Socket } from 'socket.io';
import { AuthService } from '../../auth/auth.service';

@WebSocketGateway({
  namespace: '/events',
  cors: {
    origin: (process.env.CORS_ORIGINS || 'http://localhost:3001').split(',').map((o) => o.trim()),
  },
})
export class EventsGateway implements OnGatewayConnection, OnGatewayDisconnect {
  private readonly logger = new Logger(EventsGateway.name);

  @WebSocketServer()
  server!: Server;

  constructor(private readonly auth: AuthService) {}

  /**
   * Authenticates connecting clients via a verified JWT (handshake.auth.token or Authorization header).
   * The tenant room is derived from the token only; client-supplied tenant ids are ignored.
   */
  async handleConnection(client: Socket): Promise<void> {
    const rawToken =
      (client.handshake.auth?.token as string | undefined) ||
      (client.handshake.headers['authorization'] as string | undefined)?.replace(/^Bearer\s+/i, '');
    const verified = rawToken ? this.auth.verify(rawToken) : null;
    // also reject deactivated users and revoked tokens, not just forged ones
    const claims = verified && (await this.auth.authenticate(verified)) ? verified : null;

    if (!claims) {
      this.logger.warn(`Unauthorized WebSocket connection rejected: Socket ${client.id}`);
      client.emit('error', { message: 'Authentication required: valid JWT in handshake.auth.token' });
      client.disconnect(true);
      return;
    }

    client.data.tenantId = claims.tenantId;
    client.data.userId = claims.userId;
    const room = `tenant:${claims.tenantId}`;
    client.join(room);

    this.logger.log(`WebSocket client ${client.id} joined channel ${room}`);
  }

  handleDisconnect(client: Socket): void {
    this.logger.debug(`WebSocket client ${client.id} disconnected`);
  }

  /**
   * Broadcasts an event strictly to sockets belonging to the target tenant.
   */
  broadcastToTenant(tenantId: string, event: string, payload: unknown): void {
    if (!this.server) return;
    const room = `tenant:${tenantId}`;
    this.server.to(room).emit(event, {
      event,
      timestamp: new Date().toISOString(),
      payload,
    });
    this.logger.debug(`Broadcasted '${event}' to room ${room}`);
  }

  broadcastTicketClaimed(tenantId: string, payload: unknown): void {
    this.broadcastToTenant(tenantId, 'ticket.claimed', payload);
  }

  broadcastSlaWarning(tenantId: string, payload: unknown): void {
    this.broadcastToTenant(tenantId, 'sla.warning', payload);
  }

  broadcastSlaBreached(tenantId: string, payload: unknown): void {
    this.broadcastToTenant(tenantId, 'sla.breached', payload);
  }
}
