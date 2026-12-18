import axios, { AxiosInstance } from 'axios';
import { LiveDashboardMetrics, Ticket, TicketAuditLog, TicketStatus } from '../types/telemetry';

const API_BASE_URL = process.env.NEXT_PUBLIC_API_URL || 'http://localhost:3000';

export const apiClient: AxiosInstance = axios.create({
  baseURL: API_BASE_URL,
  timeout: 10000,
  headers: {
    'Content-Type': 'application/json',
  },
});

let currentTenantId: string = 'a03a3200-b6ed-4314-b1d5-a24099a62f9a';
let currentToken: string = '';

export function updateApiClientContext(tenantId: string, token: string): void {
  currentTenantId = tenantId;
  currentToken = token;
}

apiClient.interceptors.request.use((config) => {
  if (currentTenantId) {
    config.headers['x-tenant-id'] = currentTenantId;
  }
  if (currentToken) {
    config.headers['Authorization'] = `Bearer ${currentToken}`;
  }
  return config;
});

// Telemetry & Dashboard APIs
export async function fetchLiveDashboardMetrics(): Promise<LiveDashboardMetrics> {
  const { data } = await apiClient.get<LiveDashboardMetrics>('/analytics/dashboard');
  return data;
}

// Tickets & Routing APIs

/**
 * The API reports a ticket's SLA deadline as `resolutionDueAt` (computed from the tenant's SLA policy and business
 * calendar). The UI reads `targetBreachAt`. Mapping it here means no screen has to guess a deadline itself.
 */
export function normalizeTicket(raw: Ticket): Ticket {
  return { ...raw, targetBreachAt: raw.targetBreachAt ?? raw.resolutionDueAt ?? null };
}

export async function claimNextTicket(payload?: {
  agentId?: string;
  requiredSkills?: string[];
}): Promise<Ticket> {
  const { data } = await apiClient.post<{ claimed: boolean; ticket?: Ticket }>('/tickets/claim-next', payload || {});
  if (!data?.ticket) {
    throw new Error('No eligible tickets in queue for claiming.');
  }
  return normalizeTicket(data.ticket);
}

export interface TicketQuery {
  status?: string;
  priority?: string;
  assignedAgentId?: string;
  /** still being worked: OPEN, ASSIGNED, IN_PROGRESS or ON_HOLD */
  active?: boolean;
  /** only tickets nobody owns */
  unassigned?: boolean;
  /** page size (server caps it at 200) */
  take?: number;
}

/**
 * Filters are applied by the server. Without them the API returns only the 50 newest tickets of the tenant, so
 * older assigned or queued tickets silently disappeared from the screen once newer ones arrived.
 */
export async function fetchTickets(params?: TicketQuery): Promise<Ticket[]> {
  const { data } = await apiClient.get<Ticket[] | { items: Ticket[]; total: number }>('/tickets', { params });
  const items = Array.isArray(data) ? data : data?.items || [];
  return items.map(normalizeTicket);
}

export async function fetchTicketById(id: string): Promise<Ticket> {
  const { data } = await apiClient.get<Ticket>(`/tickets/${id}`);
  return normalizeTicket(data);
}

export async function transitionTicket(
  id: string,
  newStatus: TicketStatus,
  reason?: string,
  assignedAgentId?: string,
): Promise<Ticket> {
  const { data } = await apiClient.post<Ticket>(`/tickets/${id}/transition`, {
    status: newStatus,
    reason,
    assignedAgentId,
  });
  return normalizeTicket(data);
}

export interface AgentCapacity {
  onlineAgents: number;
  totalSlots: number;
  usedSlots: number;
}

/** Real concurrency capacity of the tenant's online agents (what routing enforces). */
export async function fetchAgentCapacity(): Promise<AgentCapacity> {
  const { data } = await apiClient.get<AgentCapacity>('/analytics/capacity');
  return data;
}

// Business Calendars & Holidays APIs
export async function fetchTenantCalendar(tenantId: string): Promise<Record<string, unknown>> {
  const { data } = await apiClient.get<Record<string, unknown>>(`/tenants/${tenantId}/calendar`);
  return data;
}

export async function updateTenantCalendar(
  tenantId: string,
  payload: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const { data } = await apiClient.put<Record<string, unknown>>(`/tenants/${tenantId}/calendar`, payload);
  return data;
}

export async function fetchTenantHolidays(tenantId: string): Promise<Array<Record<string, unknown>>> {
  const { data } = await apiClient.get<Array<Record<string, unknown>>>(`/tenants/${tenantId}/holidays`);
  return data;
}

// Enterprise Webhooks & DLQ APIs
export async function fetchWebhookEndpoints(): Promise<Array<Record<string, unknown>>> {
  const { data } = await apiClient.get<Array<Record<string, unknown>>>('/webhooks/endpoints');
  return data;
}

export async function createWebhookEndpoint(payload: {
  url: string;
  subscribedEvents: string[];
}): Promise<Record<string, unknown>> {
  const { data } = await apiClient.post<Record<string, unknown>>('/webhooks/endpoints', payload);
  return data;
}

export async function fetchDlqDeliveries(): Promise<Array<Record<string, unknown>>> {
  const { data } = await apiClient.get<Array<Record<string, unknown>>>('/webhooks/dlq');
  return data;
}

export async function replayDlqDelivery(deliveryId: string): Promise<Record<string, unknown>> {
  const { data } = await apiClient.post<Record<string, unknown>>(`/webhooks/dlq/${deliveryId}/replay`);
  return data;
}

export async function replayAllEndpointDlq(endpointId: string): Promise<Record<string, unknown>> {
  const { data } = await apiClient.post<Record<string, unknown>>(`/webhooks/endpoints/${endpointId}/replay-all`);
  return data;
}

export async function resetCircuitBreaker(endpointId: string): Promise<Record<string, unknown>> {
  const { data } = await apiClient.post<Record<string, unknown>>(`/webhooks/endpoints/${endpointId}/circuit/reset`);
  return data;
}

// Immutable audit trail (real entries from PostgreSQL, newest first)
interface RawAuditLog {
  id: string;
  ticketId: string;
  tenantId: string;
  actorId?: string | null;
  action: string;
  // transitions store { status: { from, to }, reason }; ticket creation stores { status: 'OPEN', ... }
  changes?: {
    status?: string | { from?: string | null; to?: string };
    reason?: string;
    newRemainingSlaMs?: number;
    remainingSlaMs?: number;
  } | null;
  createdAt: string;
}

const DEFAULT_REASON: Record<string, string> = {
  TICKET_CREATED: 'Ticket created',
  TICKET_CLAIMED_NEXT: 'Claimed from the queue by an agent',
  TICKET_CLAIMED_SPECIFIC: 'Claimed by an agent',
  SLA_PAUSED: 'SLA frozen (ticket on hold)',
  SLA_RESUMED: 'SLA resumed',
};

/** Maps backend audit rows to timeline entries; rows that record no status change or SLA event are skipped. */
export function toTimelineEntries(rows: RawAuditLog[], currentStatus: TicketStatus): TicketAuditLog[] {
  const entries: TicketAuditLog[] = [];
  for (const row of rows) {
    const st = row.changes?.status;
    const to = (typeof st === 'string' ? st : st?.to) as TicketStatus | undefined;
    const from = (typeof st === 'object' && st ? st.from ?? null : null) as TicketStatus | null;
    const isSla = row.action === 'SLA_PAUSED' || row.action === 'SLA_RESUMED';
    if (!to && !isSla) continue;
    entries.push({
      id: row.id,
      ticketId: row.ticketId,
      tenantId: row.tenantId,
      actorId: row.actorId ?? null,
      previousStatus: from,
      newStatus: to ?? currentStatus,
      reason: row.changes?.reason ?? DEFAULT_REASON[row.action] ?? null,
      slaRemainingMs: row.changes?.newRemainingSlaMs ?? row.changes?.remainingSlaMs ?? null,
      createdAt: row.createdAt,
    });
  }
  return entries;
}

export async function fetchTicketAuditLogs(ticketId: string, currentStatus: TicketStatus): Promise<TicketAuditLog[]> {
  const { data } = await apiClient.get<RawAuditLog[]>(`/tickets/${ticketId}/audit-logs`);
  return toTimelineEntries(Array.isArray(data) ? data : [], currentStatus);
}

/** The server's own message for a failed request (validation, 403, SSRF refusal, ...), else a fallback. */
export function apiErrorMessage(err: unknown, fallback: string): string {
  const message = (err as { response?: { data?: { message?: string | string[] } } })?.response?.data?.message;
  if (Array.isArray(message)) return message.join(', ');
  return message || fallback;
}
