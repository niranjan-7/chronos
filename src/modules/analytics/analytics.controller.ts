import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  Query,
  ParseUUIDPipe,
} from '@nestjs/common';
import { AnalyticsService } from './analytics.service';
import { AnalyticsMetricsService } from './services/analytics-metrics.service';
import { WebhookDispatcherService } from './services/webhook-dispatcher.service';
import { CreateWebhookSubscriptionDto } from './dto/create-webhook-subscription.dto';
import { ADMIN_ROLES, Roles } from '../../common/decorators/roles.decorator';
import { CurrentTenant } from '../../common/decorators/current-tenant.decorator';

@Controller('analytics')
export class AnalyticsController {
  constructor(
    private readonly analyticsService: AnalyticsService,
    private readonly metricsService: AnalyticsMetricsService,
    private readonly webhookService: WebhookDispatcherService,
  ) {}

  /**
   * Pre-aggregated CQRS live metrics dashboard.
   * Reads directly from tenant-namespaced Redis Hashes for sub-50ms latency.
   * Automatically executes cache-rebuild fallback on cache miss.
   */
  @Get('dashboard')
  async getDashboard(@CurrentTenant() tenantId: string) {
    const cached = await this.metricsService.getLiveMetrics(tenantId);
    if (cached) {
      return cached;
    }
    return this.metricsService.rebuildLiveMetrics(tenantId);
  }

  /**
   * Admin: compare this tenant's live Redis metrics with PostgreSQL and repair any drift.
   */
  @Post('dashboard/reconcile')
  @Roles(...ADMIN_ROLES)
  @HttpCode(HttpStatus.OK)
  async reconcileDashboard(@CurrentTenant() tenantId: string) {
    return this.metricsService.reconcileTenant(tenantId);
  }

  @Get('capacity')
  async getCapacity() {
    return this.analyticsService.getAgentCapacity();
  }

  @Get('overview')
  async getOverview() {
    return this.analyticsService.getTenantOverview();
  }

  // --- Outbound Webhooks & DLQ Endpoints ---

  @Post('webhooks/subscriptions')
  @HttpCode(HttpStatus.CREATED)
  async createWebhookSubscription(
    @CurrentTenant() tenantId: string,
    @Body() dto: CreateWebhookSubscriptionDto,
  ) {
    return this.webhookService.createSubscription(tenantId, dto);
  }

  @Get('webhooks/subscriptions')
  async listWebhookSubscriptions(@CurrentTenant() tenantId: string) {
    return this.webhookService.listSubscriptions(tenantId);
  }

  @Get('webhooks/dlq')
  async getDeadLetterQueue(
    @CurrentTenant() tenantId: string,
    @Query('limit') limit?: string,
  ) {
    const take = limit ? parseInt(limit, 10) : 50;
    return this.webhookService.getDeadLetterQueue(tenantId, take);
  }

  @Post('webhooks/dlq/:deliveryId/retry')
  @HttpCode(HttpStatus.OK)
  async retryDeadLetterDelivery(
    @CurrentTenant() tenantId: string,
    @Param('deliveryId', new ParseUUIDPipe()) deliveryId: string,
  ) {
    return this.webhookService.retryDeadLetterJob(deliveryId, tenantId);
  }
}
