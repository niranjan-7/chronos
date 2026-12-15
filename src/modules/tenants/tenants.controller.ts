import {
  Body,
  Delete,
  ForbiddenException,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Patch,
  Post,
  Put,
  ParseUUIDPipe,
} from '@nestjs/common';
import { TenantsService } from './tenants.service';
import { CreateTenantDto } from './dto/create-tenant.dto';
import { UpdateTenantDto } from './dto/update-tenant.dto';
import { CurrentTenant } from '../../common/decorators/current-tenant.decorator';
import { ADMIN_ROLES, Roles } from '../../common/decorators/roles.decorator';
import {
  CreateHolidayDto,
  TenantCalendarService,
  UpdateCalendarDto,
} from './services/tenant-calendar.service';

function assertOwnTenant(requestedId: string, tenantId: string): void {
  if (requestedId !== tenantId) {
    throw new ForbiddenException('Cross-tenant access denied.');
  }
}

@Controller('tenants')
export class TenantsController {
  constructor(
    private readonly tenantsService: TenantsService,
    private readonly calendarService: TenantCalendarService,
  ) {}

  @Post()
  @Roles('SYSTEM')
  @HttpCode(HttpStatus.CREATED)
  async createTenant(@Body() dto: CreateTenantDto) {
    return this.tenantsService.createTenant(dto);
  }

  @Get()
  @Roles('SYSTEM')
  async listTenants() {
    return this.tenantsService.listTenants();
  }

  @Get('me')
  async getCurrentTenant(@CurrentTenant() tenantId: string) {
    return this.tenantsService.getTenantById(tenantId);
  }

  @Get(':id')
  async getTenantById(@Param('id', new ParseUUIDPipe()) id: string, @CurrentTenant() tenantId: string) {
    assertOwnTenant(id, tenantId);
    return this.tenantsService.getTenantById(id);
  }

  @Patch(':id')
  @Roles(...ADMIN_ROLES)
  async updateTenant(@Param('id', new ParseUUIDPipe()) id: string, @Body() dto: UpdateTenantDto, @CurrentTenant() tenantId: string) {
    assertOwnTenant(id, tenantId);
    return this.tenantsService.updateTenant(id, dto);
  }

  // --- Phase 5: Business Calendar & Holiday Endpoints ---

  @Get(':id/calendar')
  async getCalendar(@Param('id', new ParseUUIDPipe()) id: string, @CurrentTenant() tenantId: string) {
    assertOwnTenant(id, tenantId);
    return this.calendarService.getTenantCalendarContext(id);
  }

  @Put(':id/calendar')
  @Roles(...ADMIN_ROLES)
  async updateCalendar(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() dto: UpdateCalendarDto,
    @CurrentTenant() tenantId: string,
  ) {
    assertOwnTenant(id, tenantId);
    return this.calendarService.updateCalendar(id, dto);
  }

  @Post(':id/holidays')
  @Roles(...ADMIN_ROLES)
  async addHoliday(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() dto: CreateHolidayDto,
    @CurrentTenant() tenantId: string,
  ) {
    assertOwnTenant(id, tenantId);
    return this.calendarService.addHoliday(id, dto);
  }

  @Delete(':id/holidays/:holidayId')
  @Roles(...ADMIN_ROLES)
  async removeHoliday(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Param('holidayId', new ParseUUIDPipe()) holidayId: string,
    @CurrentTenant() tenantId: string,
  ) {
    assertOwnTenant(id, tenantId);
    return this.calendarService.removeHoliday(id, holidayId);
  }

  @Get(':id/holidays')
  async listHolidays(@Param('id', new ParseUUIDPipe()) id: string, @CurrentTenant() tenantId: string) {
    assertOwnTenant(id, tenantId);
    return this.calendarService.listHolidays(id);
  }
}
