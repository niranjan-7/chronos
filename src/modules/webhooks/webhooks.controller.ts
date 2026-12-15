import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Patch,
  Post,
  Query,
  UseGuards,
  ParseUUIDPipe,
} from '@nestjs/common';
import { CurrentTenant } from '../../common/decorators/current-tenant.decorator';
import { WebhookDispatcherService } from './services/webhook-dispatcher.service';
import { ChaosEnabledGuard } from '../../common/guards/chaos-enabled.guard';
import { ADMIN_ROLES, Roles } from '../../common/decorators/roles.decorator';
import { CircuitBreakerService } from './services/circuit-breaker.service';
import { CreateWebhookEndpointDto } from './dto/create-webhook-endpoint.dto';
import { UpdateWebhookEndpointDto } from './dto/update-webhook-endpoint.dto';

@Controller('webhooks')
@Roles(...ADMIN_ROLES)
export class WebhooksController {
  constructor(
    private readonly dispatcherService: WebhookDispatcherService,
    private readonly circuitBreakerService: CircuitBreakerService,
  ) {}

  @Post('endpoints')
  @HttpCode(HttpStatus.CREATED)
  async createEndpoint(
    @CurrentTenant() tenantId: string,
    @Body() dto: CreateWebhookEndpointDto,
  ) {
    return this.dispatcherService.createEndpoint(tenantId, dto);
  }

  @Get('endpoints')
  async listEndpoints(@CurrentTenant() tenantId: string) {
    return this.dispatcherService.listEndpoints(tenantId);
  }

  @Get('endpoints/:id')
  async getEndpoint(
    @CurrentTenant() tenantId: string,
    @Param('id', new ParseUUIDPipe()) endpointId: string,
  ) {
    return this.dispatcherService.getEndpoint(tenantId, endpointId);
  }

  @Patch('endpoints/:id')
  async updateEndpoint(
    @CurrentTenant() tenantId: string,
    @Param('id', new ParseUUIDPipe()) endpointId: string,
    @Body() dto: UpdateWebhookEndpointDto,
  ) {
    return this.dispatcherService.updateEndpoint(tenantId, endpointId, dto);
  }

  @Delete('endpoints/:id')
  async deleteEndpoint(
    @CurrentTenant() tenantId: string,
    @Param('id', new ParseUUIDPipe()) endpointId: string,
  ) {
    return this.dispatcherService.deleteEndpoint(tenantId, endpointId);
  }

  @Get('dlq')
  async getDeadLetterQueue(
    @CurrentTenant() tenantId: string,
    @Query('limit') limit?: string,
  ) {
    const take = limit ? parseInt(limit, 10) : 50;
    return this.dispatcherService.getDeadLetterQueue(tenantId, take);
  }

  @Get('deliveries')
  async getDeliveryLogs(
    @CurrentTenant() tenantId: string,
    @Query('limit') limit?: string,
  ) {
    const take = limit ? parseInt(limit, 10) : 50;
    return this.dispatcherService.getDeliveryLogs(tenantId, take);
  }

  /**
   * Replays a single failed delivery from the Dead Letter Queue.
   */
  @Post('dlq/:deliveryId/replay')
  @HttpCode(HttpStatus.OK)
  async replayDeadLetterDelivery(
    @CurrentTenant() tenantId: string,
    @Param('deliveryId', new ParseUUIDPipe()) deliveryId: string,
  ) {
    return this.dispatcherService.replayDeadLetterDelivery(tenantId, deliveryId);
  }

  /**
   * Replays all Dead Letter Queue deliveries for a specific endpoint.
   */
  @Post('endpoints/:id/replay-all')
  @HttpCode(HttpStatus.OK)
  async replayAllEndpointFailures(
    @CurrentTenant() tenantId: string,
    @Param('id', new ParseUUIDPipe()) endpointId: string,
  ) {
    return this.dispatcherService.replayAllEndpointFailures(tenantId, endpointId);
  }

  /**
   * Manually resets circuit breaker state for an endpoint to CLOSED.
   */
  @Post('endpoints/:id/circuit/reset')
  @HttpCode(HttpStatus.OK)
  async resetCircuit(
    @CurrentTenant() tenantId: string,
    @Param('id', new ParseUUIDPipe()) endpointId: string,
  ) {
    await this.circuitBreakerService.resetCircuit(tenantId, endpointId);
    return { success: true, message: `Circuit breaker reset to CLOSED for endpoint ${endpointId}` };
  }

  /**
   * Chaos Test: Trips circuit breaker for an endpoint to OPEN for 60s.
   */
  @Post('endpoints/:id/circuit/trip')
  @UseGuards(ChaosEnabledGuard)
  @HttpCode(HttpStatus.OK)
  async tripCircuit(
    @CurrentTenant() tenantId: string,
    @Param('id', new ParseUUIDPipe()) endpointId: string,
    @Body('reason') reason?: string,
  ) {
    await this.circuitBreakerService.tripCircuit(
      tenantId,
      endpointId,
      60,
      reason ?? 'Chaos Simulator: Manual circuit breaker trip trigger',
    );
    return { success: true, message: `Circuit breaker tripped to OPEN for endpoint ${endpointId}` };
  }

  /**
   * Chaos Test: Simulates 10 rapid 500-error webhook failures to trip circuit.
   */
  @Post('endpoints/:id/circuit/simulate-failures')
  @UseGuards(ChaosEnabledGuard)
  @HttpCode(HttpStatus.OK)
  async simulateFailures(
    @CurrentTenant() tenantId: string,
    @Param('id', new ParseUUIDPipe()) endpointId: string,
    @Body('count') count?: number,
  ) {
    const failureCount = count ?? 10;
    for (let i = 0; i < failureCount; i++) {
      await this.circuitBreakerService.recordFailure(tenantId, endpointId, false, {
        statusCode: 500,
        errorMessage: 'Simulated 500 Internal Server Error (Chaos Test)',
      });
    }
    return {
      success: true,
      message: `Recorded ${failureCount} simulated failures for endpoint ${endpointId}`,
    };
  }
}
