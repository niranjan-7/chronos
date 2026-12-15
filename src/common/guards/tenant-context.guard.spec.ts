import { ExecutionContext, UnauthorizedException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { ClsService } from 'nestjs-cls';
import { TenantContextGuard } from './tenant-context.guard';
import { TenantAccessDeniedException } from '../exceptions/tenant-context.exception';
import { AuthService } from '../../modules/auth/auth.service';

describe('TenantContextGuard', () => {
  let guard: TenantContextGuard;
  let reflector: jest.Mocked<Reflector>;
  let cls: jest.Mocked<ClsService<any>>;
  let auth: AuthService;
  // what the database says about the caller right now
  let dbUser: { isActive: boolean; tokenVersion: number; role: string } | null;
  let findFirst: jest.Mock;

  const mockTenantId = '11111111-1111-4111-8111-111111111111';
  const otherTenantId = '22222222-2222-4222-8222-222222222222';
  const secret = 'unit-test-secret-that-is-at-least-32-chars-long';

  const tokenFor = (tenantId: string, userId = 'user-1', role = 'AGENT', tokenVersion = 0) =>
    auth.sign({ tenantId, userId, role, tokenVersion }).token;

  const config = (extra: Record<string, string> = {}) => ({
    get: jest.fn((k: string) => (k === 'JWT_SECRET' ? secret : ({ NODE_ENV: 'test', ...extra } as Record<string, string>)[k])),
  });

  beforeEach(() => {
    dbUser = { isActive: true, tokenVersion: 0, role: 'AGENT' };
    findFirst = jest.fn(async () => dbUser);
    reflector = { getAllAndOverride: jest.fn() } as unknown as jest.Mocked<Reflector>;
    cls = {
      set: jest.fn(),
      get: jest.fn(),
      getId: jest.fn().mockReturnValue('req-123'),
    } as unknown as jest.Mocked<ClsService<any>>;

    auth = new AuthService(config() as any, { user: { findFirst } } as any);
    auth.onModuleInit();
    guard = new TenantContextGuard(reflector, cls, auth);
  });

  function createMockContext(headers: Record<string, string>): ExecutionContext {
    const request = { headers, id: 'req-123' };
    return {
      switchToHttp: () => ({ getRequest: () => request, getResponse: () => ({}) }),
      getHandler: () => ({}),
      getClass: () => ({}),
    } as unknown as ExecutionContext;
  }
  const bearer = (token: string) => ({ authorization: `Bearer ${token}` });

  it('allows public routes without a token', async () => {
    reflector.getAllAndOverride.mockImplementation((key) => key === 'isPublic');
    await expect(guard.canActivate(createMockContext({}))).resolves.toBe(true);
    expect(findFirst).not.toHaveBeenCalled();
  });

  it('rejects requests with no token', async () => {
    reflector.getAllAndOverride.mockReturnValue(false);
    await expect(guard.canActivate(createMockContext({}))).rejects.toThrow(UnauthorizedException);
  });

  it('rejects a bare x-tenant-id header with no token (header alone is never trusted)', async () => {
    reflector.getAllAndOverride.mockReturnValue(false);
    await expect(guard.canActivate(createMockContext({ 'x-tenant-id': mockTenantId }))).rejects.toThrow(
      UnauthorizedException,
    );
  });

  it('rejects tokens signed with a different secret', async () => {
    reflector.getAllAndOverride.mockReturnValue(false);
    const forged = new AuthService(
      { get: (k: string) => (k === 'JWT_SECRET' ? 'another-secret-that-is-at-least-32-characters' : undefined) } as any,
      {} as any,
    );
    forged.onModuleInit();
    const token = forged.sign({ tenantId: mockTenantId, userId: 'u', role: 'TENANT_ADMIN' }).token;
    await expect(guard.canActivate(createMockContext(bearer(token)))).rejects.toThrow(UnauthorizedException);
  });

  it('rejects unsigned (alg=none) tokens', async () => {
    reflector.getAllAndOverride.mockReturnValue(false);
    const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url');
    const token = `${b64({ alg: 'none', typ: 'JWT' })}.${b64({ sub: 'u', tenantId: mockTenantId })}.`;
    await expect(guard.canActivate(createMockContext(bearer(token)))).rejects.toThrow(UnauthorizedException);
  });

  it('binds tenant and user from the token, and the role from the database', async () => {
    reflector.getAllAndOverride.mockReturnValue(false);
    dbUser = { isActive: true, tokenVersion: 0, role: 'SUPERVISOR' }; // promoted since the token was issued
    const ctx = createMockContext(bearer(tokenFor(mockTenantId, 'user-1', 'AGENT')));
    await expect(guard.canActivate(ctx)).resolves.toBe(true);
    expect(cls.set).toHaveBeenCalledWith('tenantId', mockTenantId);
    expect(cls.set).toHaveBeenCalledWith('userId', 'user-1');
    expect(cls.set).toHaveBeenCalledWith('userRoles', ['SUPERVISOR']);
  });

  it('accepts a matching x-tenant-id header', async () => {
    reflector.getAllAndOverride.mockReturnValue(false);
    const ctx = createMockContext({ 'x-tenant-id': mockTenantId, ...bearer(tokenFor(mockTenantId)) });
    await expect(guard.canActivate(ctx)).resolves.toBe(true);
  });

  it('rejects a header tenant that differs from the token tenant', async () => {
    reflector.getAllAndOverride.mockReturnValue(false);
    const ctx = createMockContext({ 'x-tenant-id': otherTenantId, ...bearer(tokenFor(mockTenantId)) });
    await expect(guard.canActivate(ctx)).rejects.toThrow(TenantAccessDeniedException);
  });

  describe('revocation (validly signed tokens that must no longer work)', () => {
    beforeEach(() => reflector.getAllAndOverride.mockReturnValue(false));

    it('rejects a token whose user was deactivated', async () => {
      dbUser = { isActive: false, tokenVersion: 0, role: 'AGENT' };
      await expect(guard.canActivate(createMockContext(bearer(tokenFor(mockTenantId))))).rejects.toThrow(
        /no longer valid/,
      );
    });

    it('rejects a token whose user was deleted', async () => {
      dbUser = null;
      await expect(guard.canActivate(createMockContext(bearer(tokenFor(mockTenantId))))).rejects.toThrow(
        UnauthorizedException,
      );
    });

    it('rejects a token issued before the last password change or reset', async () => {
      dbUser = { isActive: true, tokenVersion: 2, role: 'AGENT' };
      const stale = tokenFor(mockTenantId, 'user-1', 'AGENT', 1);
      await expect(guard.canActivate(createMockContext(bearer(stale)))).rejects.toThrow(UnauthorizedException);
      const fresh = tokenFor(mockTenantId, 'user-1', 'AGENT', 2);
      await expect(guard.canActivate(createMockContext(bearer(fresh)))).resolves.toBe(true);
    });

    it('treats tokens without a version claim as version 0', async () => {
      const jwt = require('jsonwebtoken');
      const legacy = jwt.sign({ tenantId: mockTenantId, roles: ['AGENT'] }, secret, {
        algorithm: 'HS256', subject: 'user-1', issuer: 'chronos', audience: 'chronos-api', expiresIn: '1h',
      });
      await expect(guard.canActivate(createMockContext(bearer(legacy)))).resolves.toBe(true);
      dbUser = { isActive: true, tokenVersion: 1, role: 'AGENT' };
      await expect(guard.canActivate(createMockContext(bearer(legacy)))).rejects.toThrow(UnauthorizedException);
    });
  });

  describe('session cache', () => {
    it('caches the lookup for the configured window, and invalidateUser applies a change immediately', async () => {
      reflector.getAllAndOverride.mockReturnValue(false);
      const cached = new AuthService(config({ AUTH_SESSION_CACHE_MS: '60000' }) as any, { user: { findFirst } } as any);
      cached.onModuleInit();
      const g = new TenantContextGuard(reflector, cls, cached);
      const token = cached.sign({ tenantId: mockTenantId, userId: 'user-1', role: 'AGENT' }).token;

      await g.canActivate(createMockContext(bearer(token)));
      await g.canActivate(createMockContext(bearer(token)));
      expect(findFirst).toHaveBeenCalledTimes(1);

      dbUser = { isActive: false, tokenVersion: 0, role: 'AGENT' };
      cached.invalidateUser('user-1'); // what UsersService does on the replica that made the change
      await expect(g.canActivate(createMockContext(bearer(token)))).rejects.toThrow(UnauthorizedException);
      expect(findFirst).toHaveBeenCalledTimes(2);
    });

    it('does not cache when disabled (the default under test)', async () => {
      reflector.getAllAndOverride.mockReturnValue(false);
      const token = tokenFor(mockTenantId);
      await guard.canActivate(createMockContext(bearer(token)));
      await guard.canActivate(createMockContext(bearer(token)));
      expect(findFirst).toHaveBeenCalledTimes(2);
    });
  });
});
