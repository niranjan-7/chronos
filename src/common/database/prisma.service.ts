import {
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import { Prisma, PrismaClient } from '@prisma/client';
import { AsyncLocalStorage } from 'async_hooks';
import { ClsServiceManager } from 'nestjs-cls';

/**
 * Row-Level Security context. The tenant normally comes from the request's CLS store (set by the auth
 * guard, or by `cls.runWith` in queue workers); `withTenant` / `asSystem` override it explicitly.
 */
interface RlsContext {
  tenantId?: string;
  /** Explicit system work that must see every tenant (relay sweeps, reconcilers, platform admin). */
  bypass?: boolean;
  /** True while running inside our interactive-transaction wrapper (config already applied). */
  inTx?: boolean;
}

const rlsStorage = new AsyncLocalStorage<RlsContext>();

function resolveContext(): RlsContext {
  const explicit = rlsStorage.getStore() ?? {};
  if (explicit.bypass || explicit.tenantId) return explicit;
  try {
    const cls = ClsServiceManager.getClsService();
    if (cls.isActive()) {
      const tenantId = cls.get('tenantId') as string | undefined;
      if (tenantId) return { ...explicit, tenantId };
    }
  } catch {
    /* no CLS in this async context */
  }
  return explicit;
}

/** `SELECT set_config(...)` that scopes the *current transaction* to a tenant (or system bypass). */
function setConfigSql(ctx: RlsContext): Prisma.Sql {
  const tenant = ctx.bypass ? '' : (ctx.tenantId ?? '');
  const bypass = ctx.bypass ? 'on' : 'off';
  return Prisma.sql`SELECT set_config('app.current_tenant', ${tenant}, true), set_config('app.bypass_rls', ${bypass}, true)`;
}

/**
 * Whether Row-Level Security enforcement is active. When on, the connection (DATABASE_URL) must use the
 * restricted runtime role created by `npm run db:rls`; as a superuser/owner Postgres ignores RLS.
 */
export function rlsEnabled(): boolean {
  return process.env.RLS_ENABLED === 'true';
}

@Injectable()
export class PrismaService
  extends PrismaClient
  implements OnModuleInit, OnModuleDestroy
{
  private readonly logger = new Logger(PrismaService.name);

  constructor() {
    super({
      log:
        process.env.NODE_ENV === 'development'
          ? [
              { emit: 'event', level: 'query' },
              { emit: 'stdout', level: 'info' },
              { emit: 'stdout', level: 'warn' },
              { emit: 'stdout', level: 'error' },
            ]
          : [{ emit: 'stdout', level: 'error' }],
    });

    if (rlsEnabled()) {
      // Returning an object from a constructor replaces `this`: callers get the RLS-aware client.
      return createRlsClient(this) as unknown as this;
    }
  }

  /** Runs `fn` scoped to a tenant (all queries inside see only that tenant under RLS). */
  withTenant<T>(tenantId: string, fn: () => Promise<T>): Promise<T> {
    // `await` inside the context: Prisma promises are lazy and only start on `then`, which must happen here
    return rlsStorage.run({ ...rlsStorage.getStore(), tenantId, bypass: false }, async () => await fn());
  }

  /**
   * Runs `fn` with RLS bypassed. Use only for work that is cross-tenant by nature (outbox relay,
   * reconcilers, tenant provisioning, login); prefer `withTenant` whenever the tenant is known.
   */
  asSystem<T>(fn: () => Promise<T>): Promise<T> {
    return rlsStorage.run({ ...rlsStorage.getStore(), bypass: true }, async () => await fn());
  }

  async onModuleInit(): Promise<void> {
    try {
      await this.$connect();
      this.logger.log(
        `Successfully established connection to PostgreSQL database${rlsEnabled() ? ' (RLS enforcement on)' : ''}.`,
      );
    } catch (error) {
      this.logger.error('Failed to connect to PostgreSQL database:', error);
      // We do not throw in test/mock mode if postgres is offline
    }
  }

  async onModuleDestroy(): Promise<void> {
    await this.$disconnect();
    this.logger.log('Closed connection to PostgreSQL database.');
  }

  async isHealthy(): Promise<boolean> {
    try {
      await this.asSystem(() => this.$queryRaw`SELECT 1`);
      return true;
    } catch {
      return false;
    }
  }
}

/**
 * Wraps the client so every statement runs in a transaction whose first statement sets
 * `app.current_tenant` / `app.bypass_rls`; Postgres RLS policies key off those settings.
 *
 *  - model operations: batched [set_config, operation] transaction via a query extension
 *  - $queryRaw/$executeRaw(+Unsafe): same batching in a Proxy
 *  - interactive $transaction(fn): config applied once at the start of the transaction
 *  - array-form $transaction is rejected (it cannot be combined with per-operation scoping)
 */
function createRlsClient(base: PrismaClient): PrismaClient {
  const extended: any = base.$extends({
    query: {
      $allModels: {
        async $allOperations({ args, query }: { args: unknown; query: (a: unknown) => Promise<unknown> }) {
          const ctx = resolveContext();
          if (ctx.inTx) return query(args); // already scoped by the interactive-transaction wrapper
          const [, result] = await base.$transaction([
            base.$executeRaw(setConfigSql(ctx)),
            query(args) as any,
          ]);
          return result;
        },
      },
    },
  });

  const rawMethods = new Set(['$queryRaw', '$executeRaw', '$queryRawUnsafe', '$executeRawUnsafe']);

  const proxy: any = new Proxy(extended, {
    get(target, prop, receiver) {
      if (prop === '$transaction') {
        return (arg: unknown, options?: unknown) => {
          if (typeof arg !== 'function') {
            throw new Error('Array-form $transaction is not supported when RLS_ENABLED=true; use the interactive form.');
          }
          const ctx = resolveContext();
          if (ctx.inTx) return target.$transaction(arg, options); // nested: stay on the same scope
          return target.$transaction(async (tx: any) => {
            await tx.$executeRaw(setConfigSql(ctx));
            return rlsStorage.run({ ...rlsStorage.getStore(), ...ctx, inTx: true }, async () => await (arg as any)(tx));
          }, options);
        };
      }
      if (typeof prop === 'string' && rawMethods.has(prop)) {
        return (...args: unknown[]) => {
          const ctx = resolveContext();
          if (ctx.inTx) return target[prop](...args);
          // lazily evaluated: runs when awaited, like a normal Prisma promise
          const run = async () => {
            const [, result] = await base.$transaction([
              base.$executeRaw(setConfigSql(ctx)),
              (base as any)[prop](...args),
            ]);
            return result;
          };
          return { then: (res: any, rej: any) => run().then(res, rej), catch: (rej: any) => run().catch(rej) };
        };
      }
      if (prop in target) {
        const v = Reflect.get(target, prop, target);
        return typeof v === 'function' ? v.bind(target) : v;
      }
      const own = Reflect.get(base, prop, receiver);
      return typeof own === 'function' ? own.bind(receiver) : own;
    },
  });
  return proxy as PrismaClient;
}

/** Test-friendly wrappers: run `fn` scoped to a tenant / as system when `prisma` supports it, else directly. */
export function runInTenant<T>(prisma: unknown, tenantId: string, fn: () => Promise<T>): Promise<T> {
  const p = prisma as { withTenant?: PrismaService['withTenant'] };
  return typeof p?.withTenant === 'function' ? p.withTenant(tenantId, fn) : fn();
}

export function runAsSystem<T>(prisma: unknown, fn: () => Promise<T>): Promise<T> {
  const p = prisma as { asSystem?: PrismaService['asSystem'] };
  return typeof p?.asSystem === 'function' ? p.asSystem(fn) : fn();
}
