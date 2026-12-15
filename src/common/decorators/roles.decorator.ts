import { SetMetadata } from '@nestjs/common';

export const ROLES_KEY = 'requiredRoles';

/** Restricts an endpoint to callers whose verified JWT carries at least one of these roles. */
export const Roles = (...roles: string[]) => SetMetadata(ROLES_KEY, roles);

export const ADMIN_ROLES = ['TENANT_ADMIN', 'SYSTEM'];
export const SUPERVISOR_ROLES = ['TENANT_ADMIN', 'SUPERVISOR', 'SYSTEM'];
