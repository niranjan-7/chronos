import { Injectable, Logger, OnModuleInit, UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import * as jwt from 'jsonwebtoken';
import { randomBytes, scrypt as scryptCb, timingSafeEqual } from 'crypto';
import { promisify } from 'util';
import { PrismaService, runAsSystem, runInTenant } from '../../common/database/prisma.service';

const scrypt = promisify(scryptCb) as (
  password: string,
  salt: Buffer,
  keylen: number,
) => Promise<Buffer>;

const JWT_ALGORITHM = 'HS256' as const;
const JWT_ISSUER = 'chronos';
const JWT_AUDIENCE = 'chronos-api';
const MIN_SECRET_LENGTH = 32;
/** Well-known values that were committed in earlier versions; never acceptable in production. */
const KNOWN_INSECURE_SECRETS = new Set([
  'chronos-super-secret-jwt-key-32-chars-min!',
  'REPLACE_ME_with_a_random_secret_of_at_least_32_chars',
]);

export interface VerifiedClaims {
  userId: string;
  tenantId: string;
  roles: string[];
  raw: Record<string, unknown>;
}

@Injectable()
export class AuthService implements OnModuleInit {
  private readonly logger = new Logger(AuthService.name);
  private secret = '';

  constructor(
    private readonly config: ConfigService,
    private readonly prisma: PrismaService,
  ) {}

  onModuleInit(): void {
    const secret = this.config.get<string>('JWT_SECRET');
    const isProd = this.config.get<string>('NODE_ENV') === 'production';
    if (!secret || secret.length < MIN_SECRET_LENGTH) {
      throw new Error(`JWT_SECRET must be set and at least ${MIN_SECRET_LENGTH} characters long.`);
    }
    if (KNOWN_INSECURE_SECRETS.has(secret)) {
      if (isProd) {
        throw new Error('JWT_SECRET is a publicly known default value; refusing to start in production.');
      }
      this.logger.warn('JWT_SECRET is the publicly known development default. Rotate it before deploying.');
    }
    this.secret = secret;
  }

  get devLoginEnabled(): boolean {
    return (
      this.config.get<string>('NODE_ENV') !== 'production' &&
      this.config.get<string>('AUTH_DEV_LOGIN') === 'true'
    );
  }

  sign(params: { userId: string; tenantId: string; role: string }): { token: string; expiresIn: string } {
    const expiresIn = this.config.get<string>('JWT_EXPIRES_IN') || '1d';
    const token = jwt.sign(
      { tenantId: params.tenantId, role: params.role, roles: [params.role] },
      this.secret,
      {
        algorithm: JWT_ALGORITHM,
        subject: params.userId,
        issuer: JWT_ISSUER,
        audience: JWT_AUDIENCE,
        expiresIn: expiresIn as jwt.SignOptions['expiresIn'],
      },
    );
    return { token, expiresIn };
  }

  /** Strict verification: pinned algorithm, issuer, audience, expiry. Returns null on any failure. */
  verify(token: string): VerifiedClaims | null {
    try {
      const decoded = jwt.verify(token, this.secret, {
        algorithms: [JWT_ALGORITHM],
        issuer: JWT_ISSUER,
        audience: JWT_AUDIENCE,
      }) as jwt.JwtPayload;
      const userId = decoded.sub;
      const tenantId = decoded.tenantId as string | undefined;
      if (!userId || !tenantId) return null;
      const roles = Array.isArray(decoded.roles)
        ? (decoded.roles as string[])
        : decoded.role
          ? [String(decoded.role)]
          : [];
      return { userId, tenantId, roles, raw: decoded as Record<string, unknown> };
    } catch (err) {
      this.logger.debug(`JWT rejected: ${err instanceof Error ? err.message : String(err)}`);
      return null;
    }
  }

  async hashPassword(password: string): Promise<string> {
    const salt = randomBytes(16);
    const key = await scrypt(password, salt, 64);
    return `scrypt$${salt.toString('hex')}$${key.toString('hex')}`;
  }

  private async verifyPassword(password: string, stored: string | null): Promise<boolean> {
    // Always do the same work to avoid a user-enumeration timing signal.
    const [scheme, saltHex, keyHex] = (stored ?? 'scrypt$00$00').split('$');
    const salt = Buffer.from(saltHex || '00', 'hex');
    const expected = Buffer.from(keyHex || '00', 'hex');
    const actual = await scrypt(password, salt, expected.length || 64);
    return Boolean(stored) && scheme === 'scrypt' && actual.length === expected.length && timingSafeEqual(actual, expected);
  }

  async login(tenantSlug: string, email: string, password: string) {
    // The tenant is resolved from its slug before any tenant is known, so this one lookup runs as system;
    // the user lookup is then scoped to that tenant.
    const tenant = await runAsSystem(this.prisma, () => this.prisma.tenant.findUnique({ where: { slug: tenantSlug } }));
    const user = tenant
      ? await runInTenant(this.prisma, tenant.id, () =>
          this.prisma.user.findFirst({ where: { tenantId: tenant.id, email: email.toLowerCase() } }),
        )
      : null;
    const ok = await this.verifyPassword(password, user?.passwordHash ?? null);
    if (!tenant || !user || !ok || tenant.status === 'SUSPENDED') {
      throw new UnauthorizedException('Invalid credentials.');
    }
    return this.issueFor(user.id, tenant.id, user.role, user.name);
  }

  /** Development-only: mint a token for an existing seeded user without a password. */
  async devToken(tenantId: string, userId: string) {
    const user = await runInTenant(this.prisma, tenantId, () =>
      this.prisma.user.findFirst({ where: { id: userId, tenantId } }),
    );
    if (!user) throw new UnauthorizedException('Unknown user for tenant.');
    return this.issueFor(user.id, tenantId, user.role, user.name);
  }

  private issueFor(userId: string, tenantId: string, role: string, name: string) {
    const { token, expiresIn } = this.sign({ userId, tenantId, role });
    return { accessToken: token, expiresIn, user: { id: userId, tenantId, role, name } };
  }
}
