import { Injectable, Logger, OnModuleInit, UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import * as jwt from 'jsonwebtoken';
import { scrypt as scryptCb, timingSafeEqual } from 'crypto';
import { promisify } from 'util';
import { hashPassword as hashPasswordUtil } from './password.util';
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
const SESSION_CACHE_MAX_ENTRIES = 5000;

export interface VerifiedClaims {
  userId: string;
  tenantId: string;
  roles: string[];
  /** Token generation the user had when this token was issued (`tv` claim; absent = 0). */
  tokenVersion: number;
  raw: Record<string, unknown>;
}

/** What the database says about a token's user right now. */
export interface LiveSession {
  /** Authoritative roles (the database, not the possibly stale token). */
  roles: string[];
}

interface SessionRow {
  isActive: boolean;
  tokenVersion: number;
  role: string;
}

@Injectable()
export class AuthService implements OnModuleInit {
  private readonly logger = new Logger(AuthService.name);
  private secret = '';
  private sessionCacheMs = 0;
  private readonly sessionCache = new Map<string, { until: number; row: SessionRow | null }>();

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

    // A short in-process cache keeps the per-request user check cheap. It bounds how long a revoked token
    // can still work on *other* replicas; the replica that made the change is invalidated immediately.
    const configured = this.config.get<string>('AUTH_SESSION_CACHE_MS');
    this.sessionCacheMs =
      configured !== undefined && configured !== '' && !Number.isNaN(Number(configured))
        ? Math.max(0, Number(configured))
        : this.config.get<string>('NODE_ENV') === 'test'
          ? 0
          : 5000;
  }

  get devLoginEnabled(): boolean {
    return (
      this.config.get<string>('NODE_ENV') !== 'production' &&
      this.config.get<string>('AUTH_DEV_LOGIN') === 'true'
    );
  }

  sign(params: {
    userId: string;
    tenantId: string;
    role: string;
    tokenVersion?: number;
  }): { token: string; expiresIn: string } {
    const expiresIn = this.config.get<string>('JWT_EXPIRES_IN') || '1d';
    const token = jwt.sign(
      { tenantId: params.tenantId, role: params.role, roles: [params.role], tv: params.tokenVersion ?? 0 },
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

  /**
   * Cryptographic verification only: pinned algorithm, issuer, audience, expiry. Returns null on any failure.
   * Use {@link authenticate} to also check the user still exists, is active and the token is not revoked.
   */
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
      const tokenVersion = typeof decoded.tv === 'number' ? decoded.tv : 0;
      return { userId, tenantId, roles, tokenVersion, raw: decoded as Record<string, unknown> };
    } catch (err) {
      this.logger.debug(`JWT rejected: ${err instanceof Error ? err.message : String(err)}`);
      return null;
    }
  }

  /**
   * Revocation check against the database (the source of truth): the user must still exist in the token's
   * tenant, be active, and the token must carry the user's current token version. Deactivating a user,
   * changing or resetting a password bumps the version, which invalidates every token issued before.
   * Roles are taken from the database so role changes apply immediately.
   */
  async authenticate(claims: VerifiedClaims): Promise<LiveSession | null> {
    const row = await this.loadSessionRow(claims.userId, claims.tenantId);
    if (!row || !row.isActive || row.tokenVersion !== claims.tokenVersion) return null;
    return { roles: [row.role] };
  }

  /** Drops the cached session of a user so a change made on this replica takes effect immediately. */
  invalidateUser(userId: string): void {
    for (const key of this.sessionCache.keys()) {
      if (key.endsWith(`:${userId}`)) this.sessionCache.delete(key);
    }
  }

  private async loadSessionRow(userId: string, tenantId: string): Promise<SessionRow | null> {
    const key = `${tenantId}:${userId}`;
    const now = Date.now();
    if (this.sessionCacheMs > 0) {
      const hit = this.sessionCache.get(key);
      if (hit && hit.until > now) return hit.row;
    }
    const user = await runInTenant(this.prisma, tenantId, () =>
      this.prisma.user.findFirst({
        where: { id: userId, tenantId },
        select: { isActive: true, tokenVersion: true, role: true },
      }),
    );
    const row = user ? { isActive: user.isActive, tokenVersion: user.tokenVersion, role: String(user.role) } : null;
    if (this.sessionCacheMs > 0) {
      if (this.sessionCache.size >= SESSION_CACHE_MAX_ENTRIES) this.sessionCache.clear();
      this.sessionCache.set(key, { until: now + this.sessionCacheMs, row });
    }
    return row;
  }

  hashPassword(password: string): Promise<string> {
    return hashPasswordUtil(password);
  }

  /** Constant-time check of a password against a stored hash (`null` hash still costs a full scrypt). */
  async verifyPassword(password: string, stored: string | null): Promise<boolean> {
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
    if (!tenant || !user || !ok || !user.isActive || tenant.status === 'SUSPENDED') {
      throw new UnauthorizedException('Invalid credentials.');
    }
    return this.issueFor(user);
  }

  /** Development-only: mint a token for an existing seeded user without a password. */
  async devToken(tenantId: string, userId: string) {
    const user = await runInTenant(this.prisma, tenantId, () =>
      this.prisma.user.findFirst({ where: { id: userId, tenantId } }),
    );
    if (!user || !user.isActive) throw new UnauthorizedException('Unknown user for tenant.');
    return this.issueFor(user);
  }

  /** Issues a fresh access token for a user row (used after login and after the user's own password change). */
  issueFor(user: { id: string; tenantId: string; role: unknown; name: string; tokenVersion: number }) {
    const role = String(user.role);
    const { token, expiresIn } = this.sign({
      userId: user.id,
      tenantId: user.tenantId,
      role,
      tokenVersion: user.tokenVersion,
    });
    return { accessToken: token, expiresIn, user: { id: user.id, tenantId: user.tenantId, role, name: user.name } };
  }
}
