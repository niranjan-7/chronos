import {
  Body,
  Controller,
  ForbiddenException,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { CurrentTenant } from '../../common/decorators/current-tenant.decorator';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { ADMIN_ROLES, Roles, SUPERVISOR_ROLES } from '../../common/decorators/roles.decorator';
import {
  AdminResetPasswordDto,
  ChangePasswordDto,
  CreateUserDto,
  ListUsersQueryDto,
  UpdateUserDto,
} from './dto/user.dto';
import { UsersService } from './users.service';

@Controller('users')
export class UsersController {
  constructor(private readonly users: UsersService) {}

  @Get()
  @Roles(...SUPERVISOR_ROLES)
  list(@CurrentTenant() tenantId: string, @Query() query: ListUsersQueryDto) {
    return this.users.list(tenantId, query);
  }

  /** Declared before ':id' so 'me' is not parsed as an id. */
  @Get('me')
  me(@CurrentTenant() tenantId: string, @CurrentUser('userId') userId: string) {
    return this.users.getById(tenantId, userId);
  }

  @Post('me/password')
  @HttpCode(HttpStatus.OK)
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  changeOwnPassword(
    @CurrentTenant() tenantId: string,
    @CurrentUser('userId') userId: string,
    @Body() dto: ChangePasswordDto,
  ) {
    return this.users.changeOwnPassword(tenantId, userId, dto);
  }

  @Get(':id')
  getById(
    @CurrentTenant() tenantId: string,
    @CurrentUser('userId') callerId: string,
    @CurrentUser('roles') roles: string[] | undefined,
    @Param('id', new ParseUUIDPipe()) id: string,
  ) {
    const supervisor = (roles ?? []).some((r) => SUPERVISOR_ROLES.includes(r));
    if (id !== callerId && !supervisor) {
      throw new ForbiddenException('You may only view your own profile.');
    }
    return this.users.getById(tenantId, id);
  }

  @Post()
  @Roles(...ADMIN_ROLES)
  create(
    @CurrentTenant() tenantId: string,
    @CurrentUser('userId') actorId: string,
    @Body() dto: CreateUserDto,
  ) {
    return this.users.create(tenantId, dto, actorId);
  }

  @Patch(':id')
  @Roles(...ADMIN_ROLES)
  update(
    @CurrentTenant() tenantId: string,
    @CurrentUser('userId') actorId: string,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() dto: UpdateUserDto,
  ) {
    return this.users.update(tenantId, id, dto, actorId);
  }

  @Post(':id/deactivate')
  @Roles(...ADMIN_ROLES)
  @HttpCode(HttpStatus.OK)
  deactivate(
    @CurrentTenant() tenantId: string,
    @CurrentUser('userId') actorId: string,
    @Param('id', new ParseUUIDPipe()) id: string,
  ) {
    return this.users.deactivate(tenantId, id, actorId);
  }

  @Post(':id/activate')
  @Roles(...ADMIN_ROLES)
  @HttpCode(HttpStatus.OK)
  activate(
    @CurrentTenant() tenantId: string,
    @CurrentUser('userId') actorId: string,
    @Param('id', new ParseUUIDPipe()) id: string,
  ) {
    return this.users.activate(tenantId, id, actorId);
  }

  @Post(':id/reset-password')
  @Roles(...ADMIN_ROLES)
  @HttpCode(HttpStatus.OK)
  resetPassword(
    @CurrentTenant() tenantId: string,
    @CurrentUser('userId') actorId: string,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() dto: AdminResetPasswordDto,
  ) {
    return this.users.resetPassword(tenantId, id, dto, actorId);
  }
}
