import {
  CanActivate,
  ExecutionContext,
  Injectable,
  Logger,
  UnauthorizedException,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { ClsService } from 'nestjs-cls';
import { AuthService } from '../../modules/auth/auth.service';
import { AppClsStore } from '../context/app-cls.store';
import {
  AUTHORIZATION_HEADER,
  CLS_IS_SYSTEM,
  CLS_JWT_CLAIMS,
  CLS_REQUEST_ID,
  CLS_TENANT_ID,
  CLS_USER_ID,
  CLS_USER_ROLES,
  IS_PUBLIC_KEY,
  REQUEST_ID_HEADER,
  TENANT_HEADER,
} from '../constants/context.constants';
import {
  InvalidTenantIdException,
  TenantAccessDeniedException,
} from '../exceptions/tenant-context.exception';

const UUID_V4_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export interface DecodedJwtPayload {
  sub?: string;
  userId?: string;
  tenantId?: string;
  tenant_id?: string;
  roles?: string[];
  role?: string;
  [key: string]: unknown;
}

@Injectable()
export class TenantContextGuard implements CanActivate {
  private readonly logger = new Logger(TenantContextGuard.name);

  constructor(
    private readonly reflector: Reflector,
    private readonly cls: ClsService<AppClsStore>,
    private readonly auth: AuthService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const isPublic = this.reflector.getAllAndOverride<boolean>(IS_PUBLIC_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);

    const request = context.switchToHttp().getRequest();
    const requestId =
      (request.headers[REQUEST_ID_HEADER] as string) ||
      (request.id as string) ||
      this.cls.getId?.();

    if (requestId) {
      this.cls.set(CLS_REQUEST_ID, requestId);
    }

    if (isPublic) {
      return true;
    }

    // Authentication is mandatory: tenant identity comes ONLY from a verified token.
    const authHeader = request.headers[AUTHORIZATION_HEADER] as string | undefined;
    if (!authHeader || !/^Bearer\s+/i.test(authHeader)) {
      throw new UnauthorizedException('Missing Bearer access token.');
    }
    const claims = this.auth.verify(authHeader.replace(/^Bearer\s+/i, '').trim());
    if (!claims) {
      throw new UnauthorizedException('Invalid or expired access token.');
    }

    if (!UUID_V4_REGEX.test(claims.tenantId)) {
      throw new InvalidTenantIdException(claims.tenantId);
    }

    // The x-tenant-id header is informational only; a mismatch is a spoofing attempt.
    const rawHeaderTenantId = request.headers[TENANT_HEADER];
    const headerTenantId = Array.isArray(rawHeaderTenantId)
      ? rawHeaderTenantId[0]
      : rawHeaderTenantId;
    if (headerTenantId && headerTenantId !== claims.tenantId) {
      this.logger.warn(
        `Cross-tenant access attempt detected! Header: ${headerTenantId}, Token: ${claims.tenantId}`,
      );
      throw new TenantAccessDeniedException();
    }

    // The signature only proves we issued the token. Confirm the user still exists, is active and the token
    // has not been revoked (deactivation / password change bump the user's token version). Roles come from
    // the database so role changes apply immediately.
    const session = await this.auth.authenticate(claims);
    if (!session) {
      throw new UnauthorizedException('Session is no longer valid. Please sign in again.');
    }

    this.bindContext(claims.tenantId, claims.userId, session.roles, claims.raw, request);
    return true;
  }

  private bindContext(
    tenantId: string,
    userId: string | undefined,
    roles: string[],
    jwtClaims: Record<string, unknown> | undefined,
    request: Record<string, unknown>,
  ): void {
    this.cls.set(CLS_TENANT_ID, tenantId);
    this.cls.set(CLS_IS_SYSTEM, false);

    if (userId) {
      this.cls.set(CLS_USER_ID, userId);
    }
    if (roles && roles.length > 0) {
      this.cls.set(CLS_USER_ROLES, roles);
    }
    if (jwtClaims) {
      this.cls.set(CLS_JWT_CLAIMS, jwtClaims);
    }

    // Attach to request object for easy debugging/inspection
    request.tenantId = tenantId;
    request.user = {
      userId,
      roles,
      tenantId,
      jwtClaims,
    };
  }
}
