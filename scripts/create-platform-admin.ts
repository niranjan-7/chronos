/**
 * Creates (or resets the password of) a platform administrator: a user with the SYSTEM role in a dedicated
 * "platform" tenant. SYSTEM users can provision tenants (POST /tenants) and are the only way to bootstrap a
 * fresh deployment, since every other route requires an existing tenant user.
 *
 *   npm run admin:create -- --email ops@example.com [--name "Ops"] [--tenant-slug platform] [--reset-password]
 *
 *   PLATFORM_ADMIN_PASSWORD   password to set (min 12 chars). If omitted a random one is generated and printed
 *                             once. Prefer the env var over a flag: flags land in shell history.
 *   OWNER_DATABASE_URL        schema-owner connection (falls back to DATABASE_URL). Run as the owner, not the
 *                             restricted RLS role.
 */
import 'dotenv/config';
import { PrismaClient, UserRole } from '@prisma/client';
import { generatePassword, hashPassword, MIN_PASSWORD_LENGTH } from '../src/modules/auth/password.util';

export interface PlatformAdminOptions {
  email: string;
  name?: string;
  tenantSlug?: string;
  password?: string;
  resetPassword?: boolean;
}

export interface PlatformAdminResult {
  tenantId: string;
  tenantSlug: string;
  userId: string;
  email: string;
  /** Present only when it was generated here; shown to the operator once. */
  generatedPassword?: string;
  created: boolean;
}

export async function createPlatformAdmin(
  prisma: PrismaClient,
  opts: PlatformAdminOptions,
): Promise<PlatformAdminResult> {
  const email = opts.email.trim().toLowerCase();
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw new Error(`'${opts.email}' is not a valid email address.`);
  const slug = opts.tenantSlug ?? 'platform';
  if (!/^[a-z0-9-]+$/.test(slug)) throw new Error('Tenant slug must be lowercase alphanumeric/hyphen.');

  let generatedPassword: string | undefined;
  let password = opts.password;
  if (password === undefined) {
    password = generatePassword();
    generatedPassword = password;
  }
  if (password.length < MIN_PASSWORD_LENGTH) {
    throw new Error(`Password must be at least ${MIN_PASSWORD_LENGTH} characters.`);
  }

  const tenant = await prisma.tenant.upsert({
    where: { slug },
    update: {},
    create: { name: 'Chronos Platform', slug },
  });

  const existing = await prisma.user.findFirst({ where: { tenantId: tenant.id, email } });
  if (existing && !opts.resetPassword) {
    throw new Error(`User '${email}' already exists in tenant '${slug}'. Pass --reset-password to set a new password.`);
  }
  if (existing && existing.role !== UserRole.SYSTEM) {
    throw new Error(`User '${email}' exists with role ${existing.role}; refusing to promote it to SYSTEM.`);
  }

  const passwordHash = await hashPassword(password);
  const user = existing
    ? await prisma.user.update({ where: { id: existing.id }, data: { passwordHash } })
    : await prisma.user.create({
        data: {
          tenantId: tenant.id,
          email,
          name: opts.name ?? 'Platform Admin',
          role: UserRole.SYSTEM,
          passwordHash,
        },
      });

  return { tenantId: tenant.id, tenantSlug: slug, userId: user.id, email, generatedPassword, created: !existing };
}

function parseArgs(argv: string[]): PlatformAdminOptions {
  const out: Record<string, string | boolean> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) throw new Error(`Unexpected argument '${a}'`);
    const key = a.slice(2);
    if (key === 'reset-password') out[key] = true;
    else out[key] = argv[++i];
  }
  if (!out.email || typeof out.email !== 'string') throw new Error('--email is required');
  return {
    email: out.email,
    name: out.name as string | undefined,
    tenantSlug: out['tenant-slug'] as string | undefined,
    resetPassword: Boolean(out['reset-password']),
    password: process.env.PLATFORM_ADMIN_PASSWORD || undefined,
  };
}

if (require.main === module) {
  (async () => {
    const url = process.env.OWNER_DATABASE_URL || process.env.DATABASE_URL;
    if (!url) throw new Error('OWNER_DATABASE_URL or DATABASE_URL is required');
    const prisma = new PrismaClient({ datasources: { db: { url } } });
    try {
      const r = await createPlatformAdmin(prisma, parseArgs(process.argv.slice(2)));
      console.log(`${r.created ? 'Created' : 'Updated'} platform admin ${r.email} in tenant '${r.tenantSlug}'.`);
      console.log(`Sign in with POST /auth/login { "tenantSlug": "${r.tenantSlug}", "email": "${r.email}", "password": ... }`);
      if (r.generatedPassword) {
        console.log(`\nGenerated password (shown once, store it securely):\n  ${r.generatedPassword}\n`);
      }
    } finally {
      await prisma.$disconnect();
    }
  })().catch((e) => {
    console.error(`Error: ${e instanceof Error ? e.message : e}`);
    process.exit(1);
  });
}
