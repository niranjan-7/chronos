'use client';

import React, { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useTenantStore } from '../../../stores/tenant-store';
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from '../../../components/ui/card';
import { Badge } from '../../../components/ui/badge';
import { Button } from '../../../components/ui/button';
import {
  Webhook,
  ShieldCheck,
  ShieldAlert,
  Flame,
  RotateCcw,
  CheckCircle2,
  XCircle,
  Eye,
  X,
  Code,
  Copy,
  Plus,
  AlertTriangle,
} from 'lucide-react';
import { apiClient, apiErrorMessage } from '../../../lib/api-client';

export interface WebhookEndpointUi {
  id: string;
  url: string;
  name: string;
  subscribedEvents: string[];
  isActive: boolean;
  circuitState: 'CLOSED' | 'OPEN' | 'HALF_OPEN';
  consecutiveFailures: number;
  lastSuccessAt?: string;
  lastFailureReason?: string;
  cooldownRemainingSec?: number;
}

export interface WebhookDeliveryLogUi {
  id: string;
  endpointId: string;
  url: string;
  event: string;
  httpStatus: number;
  latencyMs: number;
  attempt: number;
  maxAttempts: number;
  status: 'DELIVERED' | 'FAILED' | 'DEAD_LETTER' | 'PENDING_RETRY';
  deliveryId: string;
  signature: string;
  payload: Record<string, unknown>;
  responseBody?: string;
  errorMessage?: string;
  createdAt: string;
}

/** The events a tenant can subscribe an endpoint to. */
const SUBSCRIBABLE_EVENTS = ['sla.warning', 'sla.breach', 'ticket.escalated'] as const;

const NO_ENDPOINTS: WebhookEndpointUi[] = [];
const NO_DELIVERIES: WebhookDeliveryLogUi[] = [];

interface RawEndpoint {
  id: string;
  url: string;
  subscribedEvents: string[];
  isActive: boolean;
  circuitState: 'CLOSED' | 'OPEN' | 'HALF_OPEN';
  // live state from Redis (what the dispatcher actually uses)
  liveCircuit?: {
    state: 'CLOSED' | 'OPEN' | 'HALF_OPEN';
    consecutiveFailures: number;
    openUntil: number | null;
  } | null;
}

interface RawDelivery {
  id: string;
  endpointId: string;
  event: string;
  payload: Record<string, unknown>;
  attemptNumber: number;
  statusCode: number | null;
  responseLatencyMs: number | null;
  responseBody: string | null;
  status: 'SUCCESS' | 'PENDING_RETRY' | 'DEAD_LETTER';
  errorMessage: string | null;
  createdAt: string;
  endpoint?: { url: string } | null;
}

const MAX_ATTEMPTS = 5;

function hostOf(url: string): string {
  try {
    return new URL(url).hostname;
  } catch {
    return url;
  }
}

function toEndpointUi(ep: RawEndpoint): WebhookEndpointUi {
  const state = ep.liveCircuit?.state ?? ep.circuitState;
  const openUntil = ep.liveCircuit?.openUntil ?? null;
  const remaining = openUntil ? Math.max(0, Math.ceil((openUntil - Date.now()) / 1000)) : 0;
  return {
    id: ep.id,
    url: ep.url,
    name: hostOf(ep.url), // endpoints have no display name; the host identifies them
    subscribedEvents: ep.subscribedEvents,
    isActive: ep.isActive,
    circuitState: state,
    consecutiveFailures: ep.liveCircuit?.consecutiveFailures ?? 0,
    cooldownRemainingSec: state === 'OPEN' ? remaining : undefined,
  };
}

function toDeliveryUi(d: RawDelivery): WebhookDeliveryLogUi {
  return {
    id: d.id,
    endpointId: d.endpointId,
    url: d.endpoint?.url ?? '',
    event: d.event,
    httpStatus: d.statusCode ?? 0,
    latencyMs: d.responseLatencyMs ?? 0,
    attempt: d.attemptNumber,
    maxAttempts: MAX_ATTEMPTS,
    status: d.status === 'SUCCESS' ? 'DELIVERED' : d.status,
    deliveryId: d.id,
    signature: '', // computed per attempt and never stored
    payload: d.payload,
    responseBody: d.responseBody ?? undefined,
    errorMessage: d.errorMessage ?? undefined,
    createdAt: d.createdAt,
  };
}

export default function WebhooksPage() {
  const { activeTenant, token } = useTenantStore();
  const queryClient = useQueryClient();

  // Real endpoints (with the live Redis circuit state) and real delivery attempts from the API.
  const endpointsQuery = useQuery<WebhookEndpointUi[]>({
    queryKey: ['webhookEndpoints', activeTenant.id],
    queryFn: async () => {
      const { data } = await apiClient.get<RawEndpoint[]>('/webhooks/endpoints');
      return data.map(toEndpointUi);
    },
    enabled: !!token,
    refetchInterval: 5000,
    retry: false,
  });
  const deliveriesQuery = useQuery<WebhookDeliveryLogUi[]>({
    queryKey: ['webhookDeliveries', activeTenant.id],
    queryFn: async () => {
      const { data } = await apiClient.get<RawDelivery[]>('/webhooks/deliveries?limit=50');
      return data.map(toDeliveryUi);
    },
    enabled: !!token,
    refetchInterval: 5000,
    retry: false,
  });
  const endpoints = endpointsQuery.data ?? NO_ENDPOINTS;
  const deliveryLogs = deliveriesQuery.data ?? NO_DELIVERIES;

  const refreshAll = () => {
    void queryClient.invalidateQueries({ queryKey: ['webhookEndpoints', activeTenant.id] });
    void queryClient.invalidateQueries({ queryKey: ['webhookDeliveries', activeTenant.id] });
  };

  // Register-webhook dialog
  const [showRegister, setShowRegister] = useState(false);
  const [registerUrl, setRegisterUrl] = useState('');
  const [registerEvents, setRegisterEvents] = useState<string[]>([...SUBSCRIBABLE_EVENTS]);
  const [registerError, setRegisterError] = useState<string | null>(null);
  const [isRegistering, setIsRegistering] = useState(false);
  // The signing secret is shown once, right after creation; the API never returns it again.
  const [createdSecret, setCreatedSecret] = useState<{ url: string; secret: string } | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  // Inspection drawer state
  const [inspectedLog, setInspectedLog] = useState<WebhookDeliveryLogUi | null>(null);
  const [replayingIds, setReplayingIds] = useState<Record<string, boolean>>({});
  const [copiedHeader, setCopiedHeader] = useState(false);

  const closeRegister = () => {
    setShowRegister(false);
    setRegisterUrl('');
    setRegisterEvents([...SUBSCRIBABLE_EVENTS]);
    setRegisterError(null);
  };

  const handleRegister = async (e: React.FormEvent) => {
    e.preventDefault();
    setRegisterError(null);
    setIsRegistering(true);
    try {
      const { data } = await apiClient.post<{ url: string; signingSecret: string }>('/webhooks/endpoints', {
        url: registerUrl.trim(),
        subscribedEvents: registerEvents,
      });
      setCreatedSecret({ url: data.url, secret: data.signingSecret });
      closeRegister();
      refreshAll();
    } catch (err) {
      // e.g. "Webhook URL points at a private, loopback, link-local or reserved address." (SSRF guard)
      setRegisterError(apiErrorMessage(err, 'Could not register the webhook.'));
    } finally {
      setIsRegistering(false);
    }
  };

  const toggleRegisterEvent = (evt: string) =>
    setRegisterEvents((prev) => (prev.includes(evt) ? prev.filter((x) => x !== evt) : [...prev, evt]));

  // Reset circuit breaker action
  const handleResetCircuit = async (endpointId: string) => {
    setActionError(null);
    try {
      await apiClient.post(`/webhooks/endpoints/${endpointId}/circuit/reset`);
      refreshAll();
    } catch (err) {
      setActionError(apiErrorMessage(err, 'Could not reset the circuit breaker.'));
    }
  };

  // Chaos Test: Trip Circuit
  const handleTripCircuit = async (endpointId: string) => {
    setActionError(null);
    try {
      await apiClient.post(`/webhooks/endpoints/${endpointId}/circuit/trip`, {
        reason: 'Manual Chaos Simulation Trip',
      });
      refreshAll();
    } catch (err) {
      setActionError(apiErrorMessage(err, 'Could not trip the circuit breaker (chaos endpoints may be disabled).'));
    }
  };

  // Replay DLQ Delivery: re-queues the real delivery; its status updates when the worker finishes
  const handleReplayDelivery = async (delivery: WebhookDeliveryLogUi) => {
    setActionError(null);
    setReplayingIds((prev) => ({ ...prev, [delivery.id]: true }));
    try {
      await apiClient.post(`/webhooks/dlq/${delivery.deliveryId}/replay`);
      refreshAll();
    } catch (err) {
      setActionError(apiErrorMessage(err, 'Could not replay the delivery.'));
    } finally {
      setReplayingIds((prev) => ({ ...prev, [delivery.id]: false }));
    }
  };

  const copyToClipboard = (text: string) => {
    navigator.clipboard.writeText(text);
    setCopiedHeader(true);
    setTimeout(() => setCopiedHeader(false), 2000);
  };

  const dlqCount = deliveryLogs.filter((d) => d.status === 'DEAD_LETTER').length;

  return (
    <div className="space-y-6">
      {/* Top Header Card */}
      <Card className="border-slate-800 bg-slate-900/60 backdrop-blur-md">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
          <div className="flex items-center gap-3">
            <div className="w-12 h-12 rounded-xl bg-indigo-950/80 border border-indigo-500/30 flex items-center justify-center shadow-lg shadow-indigo-950/50">
              <Webhook className="w-6 h-6 text-indigo-400" />
            </div>
            <div>
              <div className="flex items-center gap-2">
                <h1 className="text-lg font-bold text-slate-100">
                  Outbound Webhooks & Circuit Breakers
                </h1>
                <Badge variant="outline" className="text-xs font-mono">
                  HMAC-SHA256 • Retries w/ Jitter
                </Badge>
              </div>
              <p className="text-xs text-slate-400 font-mono mt-0.5">
                Tenant: <span className="text-slate-200 font-semibold">{activeTenant.name}</span> • Active Endpoints:{' '}
                <span className="text-indigo-300">{endpoints.length}</span> • DLQ Items:{' '}
                <span className="text-rose-400 font-semibold">{dlqCount}</span>
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2">
            <Button
              className="bg-indigo-600 hover:bg-indigo-500 text-white text-xs px-3 py-2 flex items-center gap-1.5"
              onClick={() => setShowRegister(true)}
            >
              <Plus className="w-3.5 h-3.5" />
              Register Webhook
            </Button>
          </div>
        </div>
      </Card>

      {createdSecret && (
        <div role="status" className="p-3 rounded-lg bg-emerald-950/40 border border-emerald-500/40 text-emerald-200 text-xs font-mono space-y-2">
          <p className="font-semibold">Webhook registered for {createdSecret.url}</p>
          <p>
            Signing secret (shown once; store it now, you will not be able to see it again):
          </p>
          <code className="block p-2 rounded bg-slate-950 border border-slate-800 break-all text-emerald-300">
            {createdSecret.secret}
          </code>
          <Button variant="outline" onClick={() => setCreatedSecret(null)} className="text-xs px-3 py-1">
            I have saved it
          </Button>
        </div>
      )}

      {actionError && (
        <div role="alert" className="p-2.5 rounded-lg bg-rose-950/40 border border-rose-500/40 text-rose-300 text-xs flex items-center gap-2">
          <AlertTriangle className="w-4 h-4 text-rose-400 shrink-0" />
          <span>{actionError}</span>
        </div>
      )}

      {endpointsQuery.isError && (
        <div role="alert" className="p-2.5 rounded-lg bg-amber-950/40 border border-amber-500/40 text-amber-300 text-xs flex items-center gap-2">
          <AlertTriangle className="w-4 h-4 text-amber-400 shrink-0" />
          <span>
            Webhooks could not be loaded: {apiErrorMessage(endpointsQuery.error, 'request failed')}. Managing webhooks
            requires a tenant administrator.
          </span>
        </div>
      )}

      {/* Circuit Breaker Status Grid */}
      <div>
        <h2 className="text-sm font-semibold text-slate-200 mb-3 flex items-center gap-2">
          <ShieldCheck className="w-4 h-4 text-emerald-400" />
          Redis-Backed Circuit Breaker Monitor
        </h2>
        <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
          {endpoints.length === 0 && !endpointsQuery.isError && (
            <p className="md:col-span-3 text-xs text-slate-500 font-mono py-6 text-center">
              {endpointsQuery.isLoading ? 'Loading endpoints...' : 'No webhook endpoints registered yet. Use "Register Webhook" to add one.'}
            </p>
          )}
          {endpoints.map((ep) => {
            const isOpen = ep.circuitState === 'OPEN';
            const isHalfOpen = ep.circuitState === 'HALF_OPEN';

            return (
              <Card
                key={ep.id}
                className={`border transition relative overflow-hidden ${
                  isOpen
                    ? 'border-rose-500/50 bg-rose-950/15 shadow-lg shadow-rose-950/30'
                    : isHalfOpen
                    ? 'border-amber-500/40 bg-amber-950/15'
                    : 'border-slate-800 bg-slate-900/40 hover:border-slate-700'
                }`}
              >
                <CardHeader className="pb-2">
                  <div className="flex items-start justify-between gap-2">
                    <div>
                      <CardTitle className="text-xs font-bold text-slate-100">
                        {ep.name}
                      </CardTitle>
                      <p className="text-[11px] font-mono text-slate-400 truncate max-w-[240px] mt-0.5">
                        {ep.url}
                      </p>
                    </div>

                    {/* Circuit State Badge */}
                    {isOpen ? (
                      <Badge variant="rose" className="text-[10px] py-0.5 px-2 font-bold animate-pulse-glow flex items-center gap-1">
                        <Flame className="w-3 h-3 text-rose-300" />
                        OPEN (Tripped)
                      </Badge>
                    ) : isHalfOpen ? (
                      <Badge variant="warning" className="text-[10px] py-0.5 px-2 font-bold flex items-center gap-1">
                        <ShieldAlert className="w-3 h-3 text-amber-300" />
                        HALF_OPEN (Probe)
                      </Badge>
                    ) : (
                      <Badge variant="healthy" className="text-[10px] py-0.5 px-2 font-bold flex items-center gap-1">
                        <ShieldCheck className="w-3 h-3 text-emerald-300" />
                        CLOSED (Healthy)
                      </Badge>
                    )}
                  </div>
                </CardHeader>

                <CardContent className="space-y-3 pt-1">
                  {/* Failure Meter */}
                  <div>
                    <div className="flex items-center justify-between text-[11px] font-mono mb-1">
                      <span className="text-slate-400">Consecutive Failures:</span>
                      <span
                        className={`font-semibold ${
                          isOpen ? 'text-rose-400' : 'text-slate-300'
                        }`}
                      >
                        {ep.consecutiveFailures} / 10 Threshold
                      </span>
                    </div>
                    <div className="w-full h-1.5 rounded-full bg-slate-800 overflow-hidden">
                      <div
                        className={`h-full transition-all ${
                          isOpen
                            ? 'bg-rose-500'
                            : ep.consecutiveFailures > 5
                            ? 'bg-amber-500'
                            : 'bg-emerald-500'
                        }`}
                        style={{ width: `${Math.min(100, (ep.consecutiveFailures / 10) * 100)}%` }}
                      />
                    </div>
                  </div>

                  {/* Subscribed Events */}
                  <div className="flex flex-wrap gap-1">
                    {ep.subscribedEvents.map((evt) => (
                      <Badge key={evt} variant="outline" className="text-[9px] py-0 px-1 font-mono">
                        {evt}
                      </Badge>
                    ))}
                  </div>

                  {isOpen && ep.cooldownRemainingSec && (
                    <div className="p-2 rounded bg-rose-950/40 border border-rose-500/30 text-[11px] font-mono text-rose-300">
                      ⚡ Cooldown active: Fast-failing HTTP dispatch ({ep.cooldownRemainingSec}s remaining).
                    </div>
                  )}

                  {/* Actions */}
                  <div className="flex items-center gap-2 pt-1 border-t border-slate-800/60">
                    {isOpen ? (
                      <Button
                        onClick={() => handleResetCircuit(ep.id)}
                        className="bg-emerald-600/90 hover:bg-emerald-600 text-white text-xs px-2.5 py-1 w-full flex items-center justify-center gap-1"
                      >
                        <RotateCcw className="w-3.5 h-3.5" />
                        Reset Circuit to CLOSED
                      </Button>
                    ) : (
                      <Button
                        onClick={() => handleTripCircuit(ep.id)}
                        className="bg-rose-950/80 hover:bg-rose-900 border border-rose-600/40 text-rose-300 text-xs px-2.5 py-1 w-full flex items-center justify-center gap-1"
                      >
                        <Flame className="w-3.5 h-3.5 text-rose-400" />
                        Trip Circuit (Chaos Test)
                      </Button>
                    )}
                  </div>
                </CardContent>
              </Card>
            );
          })}
        </div>
      </div>

      {/* Delivery Logs Table */}
      <Card className="border-slate-800 bg-slate-900/40">
        <CardHeader className="border-b border-slate-800/80 pb-3 flex flex-row items-center justify-between">
          <div>
            <CardTitle className="text-sm font-semibold text-slate-100 flex items-center gap-2">
              <Code className="w-4 h-4 text-indigo-400" />
              Webhook Delivery Attempts & Dead-Letter Queue (DLQ)
            </CardTitle>
            <CardDescription className="text-xs text-slate-400">
              Real-time audit log of outbound HTTP deliveries with signed headers and retry traces.
            </CardDescription>
          </div>
        </CardHeader>

        <CardContent className="p-0">
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs font-mono">
              <thead className="bg-slate-950/60 text-slate-400 border-b border-slate-800 uppercase text-[10px] tracking-wider">
                <tr>
                  <th className="px-4 py-3 font-semibold">Status / Code</th>
                  <th className="px-4 py-3 font-semibold">Event</th>
                  <th className="px-4 py-3 font-semibold">Destination Endpoint</th>
                  <th className="px-4 py-3 font-semibold">Latency</th>
                  <th className="px-4 py-3 font-semibold">Attempt</th>
                  <th className="px-4 py-3 font-semibold text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/60">
                {deliveryLogs.length === 0 && (
                  <tr>
                    <td colSpan={6} className="px-4 py-8 text-center text-slate-500">
                      {deliveriesQuery.isLoading ? 'Loading deliveries...' : 'No delivery attempts yet.'}
                    </td>
                  </tr>
                )}
                {deliveryLogs.map((log) => {
                  const isSuccess = log.httpStatus >= 200 && log.httpStatus < 300;
                  const isDlq = log.status === 'DEAD_LETTER';
                  const isReplaying = replayingIds[log.id];

                  return (
                    <tr
                      key={log.id}
                      className="hover:bg-slate-800/30 transition cursor-pointer"
                      onClick={() => setInspectedLog(log)}
                    >
                      <td className="px-4 py-3 whitespace-nowrap">
                        <div className="flex items-center gap-2">
                          {isSuccess ? (
                            <Badge variant="healthy" className="text-[10px] py-0 px-1.5 font-bold">
                              {log.httpStatus} OK
                            </Badge>
                          ) : isDlq ? (
                            <Badge variant="rose" className="text-[10px] py-0 px-1.5 font-bold flex items-center gap-1">
                              <XCircle className="w-3 h-3 text-rose-300" />
                              {log.httpStatus} DLQ
                            </Badge>
                          ) : (
                            <Badge variant="warning" className="text-[10px] py-0 px-1.5 font-bold">
                              {log.httpStatus} RETRY
                            </Badge>
                          )}
                        </div>
                      </td>

                      <td className="px-4 py-3 whitespace-nowrap">
                        <span className="font-semibold text-indigo-300">{log.event}</span>
                      </td>

                      <td className="px-4 py-3 max-w-[280px] truncate text-slate-300">
                        {log.url}
                      </td>

                      <td className="px-4 py-3 whitespace-nowrap text-slate-400">
                        <span
                          className={
                            log.latencyMs > 1000
                              ? 'text-amber-400 font-semibold'
                              : 'text-slate-300'
                          }
                        >
                          {log.latencyMs}ms
                        </span>
                      </td>

                      <td className="px-4 py-3 whitespace-nowrap text-slate-400">
                        {log.attempt} / {log.maxAttempts}
                      </td>

                      <td className="px-4 py-3 whitespace-nowrap text-right" onClick={(e) => e.stopPropagation()}>
                        <div className="flex items-center justify-end gap-2">
                          {isDlq && (
                            <Button
                              onClick={() => handleReplayDelivery(log)}
                              disabled={isReplaying}
                              className="bg-indigo-600 hover:bg-indigo-500 text-white text-[11px] px-2.5 py-1 flex items-center gap-1"
                            >
                              <RotateCcw className={`w-3 h-3 ${isReplaying ? 'animate-spin' : ''}`} />
                              {isReplaying ? 'Replaying...' : 'Replay DLQ'}
                            </Button>
                          )}
                          <Button
                            variant="outline"
                            onClick={() => setInspectedLog(log)}
                            className="text-[11px] px-2 py-1 text-slate-300 hover:text-slate-100 flex items-center gap-1"
                          >
                            <Eye className="w-3 h-3" />
                            Inspect
                          </Button>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </CardContent>
      </Card>

      {showRegister && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-950/80 backdrop-blur-sm">
          <form
            onSubmit={handleRegister}
            role="dialog"
            aria-label="Register webhook"
            className="bg-slate-900 border border-slate-800 rounded-xl max-w-lg w-full shadow-2xl font-mono"
          >
            <div className="px-5 py-4 border-b border-slate-800 flex items-center justify-between bg-slate-950/70">
              <h3 className="text-sm font-bold text-slate-100">Register Webhook Endpoint</h3>
              <button type="button" onClick={closeRegister} aria-label="Close" className="text-slate-400 hover:text-slate-100 p-1">
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="p-5 space-y-4 text-xs">
              <div className="space-y-1">
                <label htmlFor="webhook-url" className="text-[11px] font-bold text-slate-400 uppercase">
                  Endpoint URL
                </label>
                <input
                  id="webhook-url"
                  type="url"
                  required
                  value={registerUrl}
                  onChange={(e) => setRegisterUrl(e.target.value)}
                  placeholder="https://hooks.example.com/chronos"
                  className="w-full px-2.5 py-2 rounded border border-slate-700 bg-slate-950 text-xs text-slate-100 placeholder:text-slate-600 focus:outline-none focus:border-indigo-500"
                />
                <p className="text-[10px] text-slate-500">
                  Must be a public HTTPS address. Private, loopback and cloud-metadata addresses are rejected.
                </p>
              </div>

              <fieldset className="space-y-1.5">
                <legend className="text-[11px] font-bold text-slate-400 uppercase mb-1">Events</legend>
                {SUBSCRIBABLE_EVENTS.map((evt) => (
                  <label key={evt} className="flex items-center gap-2 text-slate-300 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={registerEvents.includes(evt)}
                      onChange={() => toggleRegisterEvent(evt)}
                      className="rounded border-slate-700 bg-slate-900"
                    />
                    {evt}
                  </label>
                ))}
              </fieldset>

              {registerError && (
                <p role="alert" className="p-2 rounded bg-rose-950/40 border border-rose-500/40 text-rose-300">
                  {registerError}
                </p>
              )}
            </div>

            <div className="px-5 py-3 border-t border-slate-800 bg-slate-950/70 flex items-center justify-end gap-2">
              <Button type="button" variant="outline" onClick={closeRegister} className="text-xs px-3 py-1.5">
                Cancel
              </Button>
              <Button
                type="submit"
                disabled={isRegistering || registerEvents.length === 0}
                className="bg-indigo-600 hover:bg-indigo-500 text-white text-xs px-3 py-1.5"
              >
                {isRegistering ? 'Registering...' : 'Register'}
              </Button>
            </div>
          </form>
        </div>
      )}

      {/* Expandable Inspection Drawer / Modal */}
      {inspectedLog && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-950/80 backdrop-blur-sm animate-fade-in">
          <div className="bg-slate-900 border border-slate-800 rounded-xl max-w-2xl w-full max-h-[85vh] flex flex-col shadow-2xl overflow-hidden font-mono">
            {/* Modal Header */}
            <div className="px-5 py-4 border-b border-slate-800 flex items-center justify-between bg-slate-950/70">
              <div className="flex items-center gap-2">
                <Code className="w-4 h-4 text-indigo-400" />
                <h3 className="text-sm font-bold text-slate-100">
                  Webhook Delivery Payload & Signature Audit
                </h3>
              </div>
              <button
                type="button"
                onClick={() => setInspectedLog(null)}
                className="text-slate-400 hover:text-slate-100 transition p-1"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            {/* Modal Body */}
            <div className="p-5 overflow-y-auto space-y-4 text-xs">
              {/* Delivery Meta */}
              <div className="grid grid-cols-2 gap-3 p-3 rounded-lg bg-slate-950 border border-slate-800 text-[11px]">
                <div>
                  <span className="text-slate-500 block">DESTINATION URL:</span>
                  <span className="text-slate-200 truncate block font-semibold">{inspectedLog.url}</span>
                </div>
                <div>
                  <span className="text-slate-500 block">EVENT TYPE:</span>
                  <span className="text-indigo-300 font-semibold">{inspectedLog.event}</span>
                </div>
                <div>
                  <span className="text-slate-500 block">HTTP STATUS / LATENCY:</span>
                  <span className="text-slate-200">
                    HTTP {inspectedLog.httpStatus} ({inspectedLog.latencyMs}ms)
                  </span>
                </div>
                <div>
                  <span className="text-slate-500 block">ATTEMPT NUMBER:</span>
                  <span className="text-slate-200">
                    {inspectedLog.attempt} of {inspectedLog.maxAttempts} (Max)
                  </span>
                </div>
              </div>

              {/* Cryptographic Headers */}
              <div>
                <div className="flex items-center justify-between mb-1">
                  <span className="text-[11px] font-bold text-slate-400 uppercase">
                    Outbound Cryptographic Headers:
                  </span>
                  <button
                    type="button"
                    onClick={() =>
                      copyToClipboard(
                        `X-Chronos-Delivery-Id: ${inspectedLog.deliveryId}`,
                      )
                    }
                    className="text-[11px] text-indigo-400 hover:text-indigo-300 flex items-center gap-1"
                  >
                    <Copy className="w-3 h-3" />
                    {copiedHeader ? 'Copied!' : 'Copy Delivery Id'}
                  </button>
                </div>
                <div className="p-3 rounded-lg bg-slate-950 border border-slate-800 text-[11px] space-y-1.5 overflow-x-auto text-slate-300">
                  <p>
                    <span className="text-indigo-400 font-semibold">X-Chronos-Delivery-Id:</span>{' '}
                    {inspectedLog.deliveryId}
                  </p>
                  <p className="break-all text-slate-400">
                    <span className="text-indigo-400 font-semibold">X-Chronos-Signature:</span> t=&lt;unix&gt;,v1=&lt;HMAC-SHA256
                    of &quot;timestamp.body&quot; with your endpoint secret&gt; (computed fresh for every attempt, not stored)
                  </p>
                  <p>
                    <span className="text-indigo-400 font-semibold">Content-Type:</span> application/json
                  </p>
                </div>
              </div>

              {/* Formatted JSON Payload */}
              <div>
                <span className="text-[11px] font-bold text-slate-400 uppercase block mb-1">
                  Request JSON Payload:
                </span>
                <pre className="p-3 rounded-lg bg-slate-950 border border-slate-800 text-[11px] text-emerald-300 overflow-x-auto max-h-[180px]">
                  {JSON.stringify(inspectedLog.payload, null, 2)}
                </pre>
              </div>

              {/* Response or Error */}
              {inspectedLog.errorMessage && (
                <div>
                  <span className="text-[11px] font-bold text-rose-400 uppercase block mb-1">
                    Delivery Error Trace:
                  </span>
                  <pre className="p-3 rounded-lg bg-rose-950/30 border border-rose-500/40 text-[11px] text-rose-300 overflow-x-auto">
                    {inspectedLog.errorMessage}
                  </pre>
                </div>
              )}

              {inspectedLog.responseBody && (
                <div>
                  <span className="text-[11px] font-bold text-slate-400 uppercase block mb-1">
                    Remote Server Response Body:
                  </span>
                  <pre className="p-3 rounded-lg bg-slate-950 border border-slate-800 text-[11px] text-slate-300 overflow-x-auto">
                    {inspectedLog.responseBody}
                  </pre>
                </div>
              )}
            </div>

            {/* Modal Footer */}
            <div className="px-5 py-3 border-t border-slate-800 bg-slate-950/70 flex items-center justify-between">
              {inspectedLog.status === 'DEAD_LETTER' ? (
                <Button
                  onClick={() => {
                    handleReplayDelivery(inspectedLog);
                    setInspectedLog(null);
                  }}
                  className="bg-indigo-600 hover:bg-indigo-500 text-white text-xs px-3 py-1.5 flex items-center gap-1.5"
                >
                  <RotateCcw className="w-3.5 h-3.5" />
                  Replay This Dead-Letter Delivery
                </Button>
              ) : (
                <span className="text-[11px] text-emerald-400 flex items-center gap-1">
                  <CheckCircle2 className="w-3.5 h-3.5" />
                  Delivery Verified & Signed
                </span>
              )}

              <Button
                variant="outline"
                onClick={() => setInspectedLog(null)}
                className="text-xs px-3 py-1.5"
              >
                Close
              </Button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
