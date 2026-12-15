import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { AgentStatus, Prisma, UserRole } from '@prisma/client';
import { PrismaService } from '../../common/database/prisma.service';
import { AuthService } from '../auth/auth.service';
import { generatePassword, hashPassword } from '../auth/password.util';
import { RoutingService } from '../routing/routing.service';
import {
  AdminResetPasswordDto,
  ChangePasswordDto,
  CreateUserDto,
  ListUsersQueryDto,
  UpdateUserDto,
} from './dto/user.dto';

/** Never expose passwordHash or tokenVersion. */
const PUBLIC_USER = {
  id: true,
  tenantId: true,
  email: true,
  name: true,
  role: true,
  status: true,
  isActive: true,
  maxConcurrentTickets: true,
  createdAt: true,
  updatedAt: true,
} satisfies Prisma.UserSelect;

export type PublicUser = Prisma.UserGetPayload<{ select: typeof PUBLIC_USER }>;

function isUniqueViolation(err: unknown): boolean {
  const e = err as { code?: string; message?: string };
  return e?.code === 'P2002' || /unique constraint/i.test(e?.message ?? '');
}

@Injectable()
export class UsersService {
  private readonly logger = new Logger('UserAdmin');

  constructor(
    private readonly prisma: PrismaService,
    private readonly auth: AuthService,
    @Optional() private readonly routing?: RoutingService,
  ) {}

  // ---------------------------------------------------------------- reads

  async list(tenantId: string, q: ListUsersQueryDto) {
    const where: Prisma.UserWhereInput = {
      tenantId,
      ...(q.role ? { role: q.role } : {}),
      ...(q.status ? { status: q.status } : {}),
      ...(q.active !== undefined ? { isActive: q.active === 'true' } : {}),
      ...(q.q
        ? {
            OR: [
              { name: { contains: q.q, mode: 'insensitive' } },
              { email: { contains: q.q, mode: 'insensitive' } },
            ],
          }
        : {}),
    };
    const skip = q.skip ?? 0;
    const take = q.take ?? 50;
    const [items, total] = await Promise.all([
      this.prisma.user.findMany({ where, select: PUBLIC_USER, orderBy: [{ name: 'asc' }, { id: 'asc' }], skip, take }),
      this.prisma.user.count({ where }),
    ]);
    return { items, total, skip, take };
  }

  async getById(tenantId: string, id: string): Promise<PublicUser> {
    const user = await this.prisma.user.findFirst({ where: { id, tenantId }, select: PUBLIC_USER });
    if (!user) throw new NotFoundException(`User '${id}' not found in current tenant.`);
    return user;
  }

  // ---------------------------------------------------------------- admin writes

  async create(tenantId: string, dto: CreateUserDto, actorId: string): Promise<PublicUser> {
    const email = dto.email.trim().toLowerCase(); // login lower-cases the email it looks up
    const existing = await this.prisma.user.findFirst({ where: { tenantId, email }, select: { id: true } });
    if (existing) throw new ConflictException(`A user with email '${email}' already exists in this tenant.`);

    const passwordHash = await hashPassword(dto.password);
    try {
      const user = await this.prisma.user.create({
        data: {
          tenantId,
          email,
          name: dto.name,
          role: dto.role as UserRole,
          passwordHash,
          ...(dto.maxConcurrentTickets ? { maxConcurrentTickets: dto.maxConcurrentTickets } : {}),
        },
        select: PUBLIC_USER,
      });
      this.audit(actorId, 'create', user.id, { role: user.role });
      return user;
    } catch (err) {
      if (isUniqueViolation(err)) {
        throw new ConflictException(`A user with email '${email}' already exists in this tenant.`);
      }
      throw err;
    }
  }

  async update(tenantId: string, id: string, dto: UpdateUserDto, actorId: string): Promise<PublicUser> {
    const target = await this.getManageable(tenantId, id);
    const changingRole = dto.role !== undefined && dto.role !== target.role;
    if (changingRole && id === actorId) {
      throw new ForbiddenException('You cannot change your own role.');
    }

    const updated = await this.prisma.$transaction(async (tx) => {
      if (changingRole && target.role === UserRole.TENANT_ADMIN && target.isActive) {
        await this.assertAnotherActiveAdmin(tx, tenantId, id);
      }
      return tx.user.update({
        where: { id },
        data: {
          ...(dto.name !== undefined ? { name: dto.name } : {}),
          ...(dto.role !== undefined ? { role: dto.role as UserRole } : {}),
          ...(dto.maxConcurrentTickets !== undefined ? { maxConcurrentTickets: dto.maxConcurrentTickets } : {}),
        },
        select: PUBLIC_USER,
      });
    });
    this.auth.invalidateUser(id); // roles are read from the database, so this applies immediately
    this.audit(actorId, 'update', id, { ...dto });
    return updated;
  }

  async deactivate(tenantId: string, id: string, actorId: string): Promise<PublicUser> {
    if (id === actorId) throw new ForbiddenException('You cannot deactivate your own account.');
    const target = await this.getManageable(tenantId, id);

    const updated = await this.prisma.$transaction(async (tx) => {
      if (target.role === UserRole.TENANT_ADMIN && target.isActive) {
        await this.assertAnotherActiveAdmin(tx, tenantId, id);
      }
      return tx.user.update({
        where: { id },
        // tokenVersion bump invalidates every token the user holds, on every replica, via the guard's DB check
        data: { isActive: false, status: AgentStatus.OFFLINE, tokenVersion: { increment: 1 } },
        select: PUBLIC_USER,
      });
    });
    this.auth.invalidateUser(id);
    await this.takeOutOfRouting(tenantId, id);
    this.audit(actorId, 'deactivate', id);
    return updated;
  }

  async activate(tenantId: string, id: string, actorId: string): Promise<PublicUser> {
    await this.getManageable(tenantId, id);
    const updated = await this.prisma.user.update({ where: { id }, data: { isActive: true }, select: PUBLIC_USER });
    this.auth.invalidateUser(id);
    this.audit(actorId, 'activate', id);
    return updated;
  }

  /** Admin sets (or generates) a new password for someone else. All their existing sessions end. */
  async resetPassword(tenantId: string, id: string, dto: AdminResetPasswordDto, actorId: string) {
    if (id === actorId) {
      throw new ForbiddenException('Use POST /users/me/password to change your own password.');
    }
    await this.getManageable(tenantId, id);
    const generated = dto.newPassword ? undefined : generatePassword();
    const passwordHash = await hashPassword(dto.newPassword ?? (generated as string));
    await this.prisma.user.update({
      where: { id },
      data: { passwordHash, tokenVersion: { increment: 1 } },
    });
    this.auth.invalidateUser(id);
    this.audit(actorId, 'reset-password', id);
    return {
      userId: id,
      // returned once, only when we generated it; hand it to the user over a secure channel
      ...(generated ? { temporaryPassword: generated } : {}),
      sessionsRevoked: true,
    };
  }

  // ---------------------------------------------------------------- self service

  /**
   * Changes the caller's own password. Every other session (any token issued before now) stops working;
   * a fresh token is returned so the current client stays signed in.
   */
  async changeOwnPassword(tenantId: string, userId: string, dto: ChangePasswordDto) {
    const user = await this.prisma.user.findFirst({ where: { id: userId, tenantId } });
    if (!user || !user.isActive) throw new NotFoundException('User not found.');

    const ok = await this.auth.verifyPassword(dto.currentPassword, user.passwordHash);
    if (!ok) throw new ForbiddenException('Current password is incorrect.');
    if (dto.newPassword === dto.currentPassword) {
      throw new BadRequestException('The new password must differ from the current one.');
    }

    const updated = await this.prisma.user.update({
      where: { id: userId },
      data: { passwordHash: await hashPassword(dto.newPassword), tokenVersion: { increment: 1 } },
    });
    this.auth.invalidateUser(userId);
    this.audit(userId, 'change-own-password', userId);
    return this.auth.issueFor(updated);
  }

  // ---------------------------------------------------------------- helpers

  /** A user this API may modify: must exist in the tenant, and platform (SYSTEM) users are off limits. */
  private async getManageable(tenantId: string, id: string) {
    const user = await this.prisma.user.findFirst({ where: { id, tenantId } });
    if (!user) throw new NotFoundException(`User '${id}' not found in current tenant.`);
    if (user.role === UserRole.SYSTEM) {
      throw new ForbiddenException('Platform (SYSTEM) users are managed with `npm run admin:create`.');
    }
    return user;
  }

  /**
   * Lock-out protection: refuses to remove or demote the tenant's last active administrator. The other
   * admins' rows are locked (FOR UPDATE) so two admins cannot demote each other concurrently.
   */
  private async assertAnotherActiveAdmin(tx: Prisma.TransactionClient, tenantId: string, excludeId: string) {
    const others = await tx.$queryRaw<{ id: string }[]>`
      SELECT id FROM users
      WHERE tenant_id = ${tenantId}::uuid
        AND role = 'TENANT_ADMIN'::"UserRole"
        AND is_active = true
        AND id <> ${excludeId}::uuid
      FOR UPDATE`;
    if (others.length === 0) {
      throw new ConflictException('This is the last active tenant administrator; promote or create another first.');
    }
  }

  /** Best effort: stop routing tickets to a deactivated agent. Their open tickets stay assigned for a supervisor. */
  private async takeOutOfRouting(tenantId: string, userId: string): Promise<void> {
    try {
      await this.routing?.updateAgentStatus(tenantId, userId, AgentStatus.OFFLINE);
    } catch (err) {
      this.logger.warn(`Could not sync routing state for deactivated user ${userId}: ${(err as Error).message}`);
    }
  }

  private audit(actorId: string, action: string, targetId: string, details?: Record<string, unknown>) {
    this.logger.log(`actor=${actorId} action=${action} target=${targetId}${details ? ` ${JSON.stringify(details)}` : ''}`);
  }
}
