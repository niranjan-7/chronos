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

  const mockTenantId = '11111111-1111-4111-8111-111111111111';
  const otherTenantId = '22222222-2222-4222-8222-222222222222';
  const secret = 'unit-test-secret-that-is-at-least-32-chars-long';

  const tokenFor = (tenantId: string, userId = 'user-1', role = 'AGENT') =>
    auth.sign({ tenantId, userId, role }).token;

  beforeEach(() => {
    reflector = { getAllAndOverride: jest.fn() } as unknown as jest.Mocked<Reflector>;
    cls = {
      set: jest.fn(),
      get: jest.fn(),
      getId: jest.fn().mockReturnValue('req-123'),
    } as unknown as jest.Mocked<ClsService<any>>;

    const config = { get: jest.fn((k: string) => (k === 'JWT_SECRET' ? secret : undefined)) };
    auth = new AuthService(config as any, {} as any);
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

  it('allows public routes without a token', () => {
    reflector.getAllAndOverride.mockImplementation((key) => key === 'isPublic');
    expect(guard.canActivate(createMockContext({}))).toBe(true);
  });

  it('rejects requests with no token', () => {
    reflector.getAllAndOverride.mockReturnValue(false);
    expect(() => guard.canActivate(createMockContext({}))).toThrow(UnauthorizedException);
  });

  it('rejects a bare x-tenant-id header with no token (header alone is never trusted)', () => {
    reflector.getAllAndOverride.mockReturnValue(false);
    expect(() => guard.canActivate(createMockContext({ 'x-tenant-id': mockTenantId }))).toThrow(
      UnauthorizedException,
    );
  });

  it('rejects tokens signed with a different secret', () => {
    reflector.getAllAndOverride.mockReturnValue(false);
    const forged = new AuthService(
      { get: (k: string) => (k === 'JWT_SECRET' ? 'another-secret-that-is-at-least-32-characters' : undefined) } as any,
      {} as any,
    );
    forged.onModuleInit();
    const token = forged.sign({ tenantId: mockTenantId, userId: 'u', role: 'TENANT_ADMIN' }).token;
    expect(() => guard.canActivate(createMockContext({ authorization: `Bearer ${token}` }))).toThrow(
      UnauthorizedException,
    );
  });

  it('rejects unsigned (alg=none) tokens', () => {
    reflector.getAllAndOverride.mockReturnValue(false);
    const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url');
    const token = `${b64({ alg: 'none', typ: 'JWT' })}.${b64({ sub: 'u', tenantId: mockTenantId })}.`;
    expect(() => guard.canActivate(createMockContext({ authorization: `Bearer ${token}` }))).toThrow(
      UnauthorizedException,
    );
  });

  it('binds tenant, user and roles from a verified token', () => {
    reflector.getAllAndOverride.mockReturnValue(false);
    const ctx = createMockContext({ authorization: `Bearer ${tokenFor(mockTenantId, 'user-1', 'SUPERVISOR')}` });
    expect(guard.canActivate(ctx)).toBe(true);
    expect(cls.set).toHaveBeenCalledWith('tenantId', mockTenantId);
    expect(cls.set).toHaveBeenCalledWith('userId', 'user-1');
    expect(cls.set).toHaveBeenCalledWith('userRoles', ['SUPERVISOR']);
  });

  it('accepts a matching x-tenant-id header', () => {
    reflector.getAllAndOverride.mockReturnValue(false);
    const ctx = createMockContext({
      'x-tenant-id': mockTenantId,
      authorization: `Bearer ${tokenFor(mockTenantId)}`,
    });
    expect(guard.canActivate(ctx)).toBe(true);
  });

  it('rejects a header tenant that differs from the token tenant', () => {
    reflector.getAllAndOverride.mockReturnValue(false);
    const ctx = createMockContext({
      'x-tenant-id': otherTenantId,
      authorization: `Bearer ${tokenFor(mockTenantId)}`,
    });
    expect(() => guard.canActivate(ctx)).toThrow(TenantAccessDeniedException);
  });
});
