import {
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma, Tenant, UserRole } from '@prisma/client';
import { hashPassword } from '../auth/password.util';
import { PrismaService, runAsSystem } from '../../common/database/prisma.service';
import { CreateTenantDto } from './dto/create-tenant.dto';
import { UpdateTenantDto } from './dto/update-tenant.dto';

@Injectable()
export class TenantsService {
  constructor(private readonly prisma: PrismaService) {}

  async createTenant(dto: CreateTenantDto): Promise<Tenant & { admin?: { id: string; email: string; role: UserRole } }> {
    // Platform-level operation (SYSTEM role): slug uniqueness spans all tenants and the new row belongs to a
    // tenant other than the caller's, so it runs as system.
    return runAsSystem(this.prisma, () => this.createTenantAsSystem(dto));
  }

  private async createTenantAsSystem(
    dto: CreateTenantDto,
  ): Promise<Tenant & { admin?: { id: string; email: string; role: UserRole } }> {
    const existing = await this.prisma.tenant.findUnique({
      where: { slug: dto.slug },
    });
    if (existing) {
      throw new ConflictException(`Tenant with slug '${dto.slug}' already exists.`);
    }

    const passwordHash = dto.admin ? await hashPassword(dto.admin.password) : undefined;

    // Tenant and its first admin are created atomically: no half-provisioned tenant nobody can sign in to.
    return this.prisma.$transaction(async (tx) => {
      const tenant = await tx.tenant.create({
        data: {
          name: dto.name,
          slug: dto.slug,
          config: (dto.config as Prisma.InputJsonValue) ?? {},
        },
      });
      if (!dto.admin) return tenant;

      const admin = await tx.user.create({
        data: {
          tenantId: tenant.id,
          email: dto.admin.email.trim().toLowerCase(), // login lower-cases the email it looks up
          name: dto.admin.name,
          role: UserRole.TENANT_ADMIN,
          passwordHash,
        },
        select: { id: true, email: true, role: true },
      });
      return { ...tenant, admin };
    });
  }

  async getTenantById(id: string): Promise<Tenant> {
    const tenant = await this.prisma.tenant.findUnique({
      where: { id },
    });
    if (!tenant) {
      throw new NotFoundException(`Tenant with ID '${id}' not found.`);
    }
    return tenant;
  }

  async getTenantBySlug(slug: string): Promise<Tenant> {
    const tenant = await this.prisma.tenant.findUnique({
      where: { slug },
    });
    if (!tenant) {
      throw new NotFoundException(`Tenant with slug '${slug}' not found.`);
    }
    return tenant;
  }

  async updateTenant(id: string, dto: UpdateTenantDto): Promise<Tenant> {
    await this.getTenantById(id);
    return this.prisma.tenant.update({
      where: { id },
      data: {
        ...(dto.name ? { name: dto.name } : {}),
        ...(dto.status ? { status: dto.status } : {}),
        ...(dto.config ? { config: dto.config as Prisma.InputJsonValue } : {}),
      },
    });
  }

  async listTenants(): Promise<Tenant[]> {
    return runAsSystem(this.prisma, () =>
      this.prisma.tenant.findMany({
        orderBy: { createdAt: 'desc' },
      }),
    );
  }
}
