import { DEFAULT_TENANTS } from '../../chronos-web/src/lib/tokens';

export const API = 'http://localhost:3100';

/** The demo tenants and personas the UI offers; the e2e database is seeded with exactly these users. */
export const [ACME, STARK, GLOBEX] = DEFAULT_TENANTS;
export const ACME_ADMIN = ACME.personas[0]; // Alex Rivera
export const SARAH = ACME.personas[1]; // agent, voice_webrtc / messaging_a2p
export const DAVID = ACME.personas[2]; // agent, billing / rest_api
export const STARK_ADMIN = STARK.personas[0]; // Tony Stark

export async function tokenFor(tenantId: string, userId: string): Promise<string> {
  const res = await fetch(`${API}/auth/dev-token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ tenantId, userId }),
  });
  if (!res.ok) throw new Error(`dev-token failed (${res.status}) for ${userId}: ${await res.text()}`);
  return ((await res.json()) as { accessToken: string }).accessToken;
}

export async function api<T = any>(token: string, method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(`${API}${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`${method} ${path} -> ${res.status}: ${await res.text()}`);
  return (await res.json()) as T;
}

let counter = 0;
/** Unique, greppable ticket title so a test only ever looks at its own data. */
export function uniqueTitle(label: string): string {
  return `E2E ${label} ${Date.now().toString(36)}${(counter++).toString(36)}`;
}

export async function createTicket(
  token: string,
  opts: { title: string; priority?: 'URGENT' | 'HIGH' | 'MEDIUM' | 'LOW'; requiredSkills?: string[] },
) {
  return api<{ id: string; ticketNumber: string; status: string }>(token, 'POST', '/tickets', {
    title: opts.title,
    description: `Created by the Playwright suite (${opts.title})`,
    priority: opts.priority ?? 'MEDIUM',
    ...(opts.requiredSkills ? { requiredSkills: opts.requiredSkills } : {}),
  });
}

export const getTicket = (token: string, id: string) =>
  api<{ id: string; status: string; assignedAgentId: string | null; title: string }>(token, 'GET', `/tickets/${id}`);

/** Decodes a JWT payload (no verification; only to assert which tenant the UI is acting for). */
export function jwtPayload(authorization: string | undefined): Record<string, any> | undefined {
  const token = authorization?.replace(/^Bearer\s+/i, '');
  const part = token?.split('.')[1];
  return part ? JSON.parse(Buffer.from(part, 'base64url').toString('utf8')) : undefined;
}

/** The only legal way forward from each state, ending in the terminal CLOSED state. */
const NEXT_STEP: Record<string, string> = {
  OPEN: 'ASSIGNED',
  ASSIGNED: 'IN_PROGRESS',
  ON_HOLD: 'IN_PROGRESS',
  IN_PROGRESS: 'RESOLVED',
  RESOLVED: 'CLOSED',
};

/**
 * Closes every ticket an agent still holds, using the real state machine (as a tenant admin).
 * Agents have a concurrency limit, so a test that leaves tickets assigned would silently disable the
 * Claim buttons of every later test.
 */
export async function releaseAgent(agentId: string): Promise<void> {
  const admin = await tokenFor(ACME.id, ACME_ADMIN.id);
  const { items } = await api<{ items: { id: string; status: string }[] }>(
    admin,
    'GET',
    `/tickets?assignedAgentId=${agentId}&take=100`,
  );
  for (const ticket of items) {
    let status = ticket.status;
    while (status !== 'CLOSED') {
      const next = NEXT_STEP[status];
      if (!next) break;
      await api(admin, 'POST', `/tickets/${ticket.id}/transition`, { status: next, reason: 'e2e cleanup' });
      status = next;
    }
  }
}

/** Puts an agent back to a known availability (OFFLINE would disable "Claim Next" for later tests). */
export async function setAgentStatus(agentId: string, status: 'ONLINE' | 'BUSY' | 'OFFLINE'): Promise<void> {
  const admin = await tokenFor(ACME.id, ACME_ADMIN.id);
  await api(admin, 'PATCH', `/routing/agents/${agentId}/status`, { status });
}

export async function deleteAllWebhookEndpoints(): Promise<void> {
  const admin = await tokenFor(ACME.id, ACME_ADMIN.id);
  const endpoints = await api<{ id: string }[]>(admin, 'GET', '/webhooks/endpoints');
  for (const ep of endpoints) await api(admin, 'DELETE', `/webhooks/endpoints/${ep.id}`);
}

export async function deleteAllHolidays(): Promise<void> {
  const admin = await tokenFor(ACME.id, ACME_ADMIN.id);
  const holidays = await api<{ id: string }[]>(admin, 'GET', `/tenants/${ACME.id}/holidays`);
  for (const h of holidays) await api(admin, 'DELETE', `/tenants/${ACME.id}/holidays/${h.id}`);
}

export async function setCalendarTimezone(timezone: string): Promise<void> {
  const admin = await tokenFor(ACME.id, ACME_ADMIN.id);
  await api(admin, 'PUT', `/tenants/${ACME.id}/calendar`, { timezone });
}
