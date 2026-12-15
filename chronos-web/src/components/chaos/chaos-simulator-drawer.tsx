'use client';

import React, { useCallback, useEffect, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { useTenantStore } from '../../stores/tenant-store';
import { apiClient, apiErrorMessage } from '../../lib/api-client';
import { Button } from '../ui/button';
import { Badge } from '../ui/badge';
import {
  Zap,
  ChevronDown,
  ChevronUp,
  Flame,
  ShieldCheck,
  ShieldAlert,
  RotateCcw,
  Sparkles,
  CheckCircle2,
  AlertTriangle,
  Play,
  Cpu,
} from 'lucide-react';

/**
 * Developer load / chaos tools. Every number and state shown here comes from the API (tickets created,
 * claims won, the Redis circuit state). Nothing is simulated client-side: when a request fails the failure is
 * shown, never replaced by invented results.
 */

type SimulatorTab = 'BURST' | 'SKIP_LOCKED' | 'CIRCUIT_BREAKER';

interface BurstTicketResult {
  id: string;
  ticketNumber: string;
  priority: string;
  skills: string[];
}

interface ClaimSlotResult {
  slot: number;
  agentId: string;
  claimedTicketId?: string;
  claimedTicketNumber?: string;
  status: 'CLAIMED' | 'NO_TICKET_AVAILABLE' | 'ERROR';
  detail?: string;
  latencyMs: number;
}

interface LiveCircuit {
  endpointId: string;
  url: string;
  state: 'CLOSED' | 'OPEN' | 'HALF_OPEN';
  consecutiveFailures: number;
  openUntil: number | null;
}

interface RawEndpoint {
  id: string;
  url: string;
  isActive: boolean;
  circuitState: 'CLOSED' | 'OPEN' | 'HALF_OPEN';
  liveCircuit?: { state: 'CLOSED' | 'OPEN' | 'HALF_OPEN'; consecutiveFailures: number; openUntil: number | null } | null;
}

const hostOf = (url: string) => {
  try {
    return new URL(url).hostname;
  } catch {
    return url;
  }
};

export function ChaosSimulatorDrawer() {
  const { activeTenant, activePersona, token } = useTenantStore();
  const queryClient = useQueryClient();

  const [isOpen, setIsOpen] = useState(false);
  const [activeTab, setActiveTab] = useState<SimulatorTab>('BURST');

  // pages showing tickets / KPIs should pick up what a simulation just did
  const refreshApp = () => {
    void queryClient.invalidateQueries({ queryKey: ['tickets'] });
    void queryClient.invalidateQueries({ queryKey: ['liveDashboardMetrics'] });
  };

  // --- 1. Burst State ---
  const [isBurstRunning, setIsBurstRunning] = useState(false);
  const [burstResults, setBurstResults] = useState<BurstTicketResult[]>([]);
  const [burstProgress, setBurstProgress] = useState(0);
  const [burstError, setBurstError] = useState<string | null>(null);

  // --- 2. 50 Claims State ---
  const [isClaimsRunning, setIsClaimsRunning] = useState(false);
  const [claimResults, setClaimResults] = useState<ClaimSlotResult[]>([]);
  const [claimNote, setClaimNote] = useState<string | null>(null);
  const [claimStats, setClaimStats] = useState<{
    totalFired: number;
    totalClaimed: number;
    duplicateCollisions: number;
    errors: number;
    totalDurationMs: number;
  } | null>(null);

  // --- 3. Circuit Breaker State (read back from Redis via the API) ---
  const [isTrippingCircuit, setIsTrippingCircuit] = useState(false);
  const [circuit, setCircuit] = useState<LiveCircuit | null>(null);
  const [circuitError, setCircuitError] = useState<string | null>(null);
  const [circuitCooldown, setCircuitCooldown] = useState(0);
  const [circuitLogs, setCircuitLogs] = useState<string[]>([]);

  // Simulation 1: 20 ticket burst (admin/supervisor only; the server creates and returns the tickets)
  const handleSimulateBurst = async () => {
    setIsBurstRunning(true);
    setBurstResults([]);
    setBurstError(null);
    setBurstProgress(0);
    try {
      const res = await apiClient.post('/tickets/simulate/burst', { count: 20 });
      const tickets = (res.data?.tickets ?? []) as {
        id: string;
        ticketNumber?: string;
        priority: string;
        requiredSkills?: string[];
      }[];
      setBurstResults(
        tickets.map((t) => ({
          id: t.id,
          ticketNumber: t.ticketNumber ?? t.id.slice(0, 8),
          priority: t.priority,
          skills: t.requiredSkills ?? [],
        })),
      );
      setBurstProgress(tickets.length);
      refreshApp();
    } catch (err) {
      setBurstError(apiErrorMessage(err, 'The burst could not be created (needs a supervisor/admin and chaos endpoints enabled).'));
    } finally {
      setIsBurstRunning(false);
    }
  };

  // Simulation 2: 50 simultaneous claims against the same queue (SKIP LOCKED)
  const handleSimulateConcurrentClaims = async () => {
    setIsClaimsRunning(true);
    setClaimResults([]);
    setClaimStats(null);

    // Race real agents: admins/supervisors may claim on behalf of the tenant's agents; an agent can only
    // claim as themselves.
    let agentIds: string[] = [activePersona.id];
    let note = `Claiming as ${activePersona.name} only (agents can claim just for themselves; sign in as an admin to race all agents).`;
    try {
      const { data } = await apiClient.get<{ items: { id: string }[] }>('/users?role=AGENT&active=true&take=100');
      if (data.items.length > 0) {
        agentIds = data.items.map((u) => u.id);
        note = `Racing ${agentIds.length} real agent${agentIds.length === 1 ? '' : 's'} of ${activeTenant.name}.`;
      }
    } catch {
      /* an agent persona cannot list users: keep the single-agent run */
    }
    setClaimNote(note);

    const startTime = performance.now();
    const results: ClaimSlotResult[] = await Promise.all(
      Array.from({ length: 50 }).map(async (_, idx): Promise<ClaimSlotResult> => {
        const agentId = agentIds[idx % agentIds.length];
        const slotStart = performance.now();
        try {
          const res = await apiClient.post('/tickets/claim-next', { agentId });
          const latencyMs = Math.round(performance.now() - slotStart);
          const ticket = res.data?.ticket;
          if (res.data?.claimed && ticket?.id) {
            return {
              slot: idx + 1,
              agentId,
              claimedTicketId: ticket.id,
              claimedTicketNumber: ticket.ticketNumber,
              status: 'CLAIMED',
              latencyMs,
            };
          }
          return {
            slot: idx + 1,
            agentId,
            status: 'NO_TICKET_AVAILABLE',
            detail: res.data?.message,
            latencyMs,
          };
        } catch (err) {
          return {
            slot: idx + 1,
            agentId,
            status: 'ERROR',
            detail: apiErrorMessage(err, 'Request failed'),
            latencyMs: Math.round(performance.now() - slotStart),
          };
        }
      }),
    );
    const duration = Math.round(performance.now() - startTime);

    // The point of the test: no ticket may be won by two claims. Compare ticket ids, as returned by the API.
    const claimedIds = results.filter((r) => r.status === 'CLAIMED').map((r) => r.claimedTicketId!);
    const duplicates = claimedIds.length - new Set(claimedIds).size;

    setClaimResults(results);
    setClaimStats({
      totalFired: results.length,
      totalClaimed: claimedIds.length,
      duplicateCollisions: duplicates,
      errors: results.filter((r) => r.status === 'ERROR').length,
      totalDurationMs: duration,
    });
    setIsClaimsRunning(false);
    refreshApp();
  };

  // Simulation 3: circuit breaker. Targets a real registered endpoint and reads the state back from Redis.
  const loadCircuit = useCallback(async (): Promise<LiveCircuit | null> => {
    try {
      const { data } = await apiClient.get<RawEndpoint[]>('/webhooks/endpoints');
      const ep = data.find((e) => e.isActive) ?? data[0];
      if (!ep) {
        setCircuit(null);
        setCircuitError('No webhook endpoint is registered. Add one under Admin > Webhooks first.');
        return null;
      }
      const live: LiveCircuit = {
        endpointId: ep.id,
        url: ep.url,
        state: ep.liveCircuit?.state ?? ep.circuitState,
        consecutiveFailures: ep.liveCircuit?.consecutiveFailures ?? 0,
        openUntil: ep.liveCircuit?.openUntil ?? null,
      };
      setCircuit(live);
      setCircuitError(null);
      return live;
    } catch (err) {
      setCircuit(null);
      // the server's reason (e.g. "Insufficient role") plus what it means for the user
      setCircuitError(
        `Could not read the circuit state: ${apiErrorMessage(err, 'request failed')}. Webhook controls require a tenant administrator.`,
      );
      return null;
    }
  }, []);

  // read the real state whenever the tab is shown
  useEffect(() => {
    if (isOpen && activeTab === 'CIRCUIT_BREAKER' && token) void loadCircuit();
  }, [isOpen, activeTab, token, activeTenant.id, loadCircuit]);

  // count down to the real reopening time reported by Redis, then re-read the state
  useEffect(() => {
    if (circuit?.state !== 'OPEN' || !circuit.openUntil) {
      setCircuitCooldown(0);
      return;
    }
    const openUntil = circuit.openUntil;
    const tick = () => {
      const remaining = Math.max(0, Math.ceil((openUntil - Date.now()) / 1000));
      setCircuitCooldown(remaining);
      if (remaining === 0) void loadCircuit();
    };
    tick();
    const interval = setInterval(tick, 1000);
    return () => clearInterval(interval);
  }, [circuit?.state, circuit?.openUntil, loadCircuit]);

  const handleTripCircuitBreaker = async () => {
    const target = circuit ?? (await loadCircuit());
    if (!target) return;
    setIsTrippingCircuit(true);
    const logs: string[] = [`Recording 10 simulated HTTP 500 failures against ${hostOf(target.url)}...`];
    setCircuitLogs([...logs]);
    try {
      await apiClient.post(`/webhooks/endpoints/${target.endpointId}/circuit/simulate-failures`, { count: 10 });
      logs.push('10 failures recorded in the Redis sliding window.');
      const live = await loadCircuit();
      if (live) {
        logs.push(
          live.state === 'OPEN'
            ? 'Circuit state read back from Redis: OPEN (fast-failing deliveries until the cooldown ends).'
            : `Circuit state read back from Redis: ${live.state} (${live.consecutiveFailures} consecutive failures).`,
        );
      }
    } catch (err) {
      logs.push(`Failed: ${apiErrorMessage(err, 'could not inject failures (chaos endpoints may be disabled).')}`);
    }
    setCircuitLogs([...logs]);
    setIsTrippingCircuit(false);
  };

  const handleResetCircuit = async () => {
    if (!circuit) return;
    try {
      await apiClient.post(`/webhooks/endpoints/${circuit.endpointId}/circuit/reset`);
      const live = await loadCircuit();
      setCircuitLogs((prev) => [...prev, `Circuit reset. State read back from Redis: ${live?.state ?? 'unknown'}.`]);
    } catch (err) {
      setCircuitLogs((prev) => [...prev, `Failed: ${apiErrorMessage(err, 'could not reset the circuit.')}`]);
    }
  };

  const circuitTripped = circuit?.state === 'OPEN';

  return (
    <div className="fixed bottom-4 right-4 z-40 font-sans">
      {!isOpen ? (
        /* Collapsed Floating Pill */
        <button
          type="button"
          onClick={() => setIsOpen(true)}
          className="flex items-center gap-2 px-3.5 py-2.5 rounded-full bg-gradient-to-r from-indigo-900 via-indigo-950 to-slate-900 border border-indigo-500/50 shadow-2xl hover:border-indigo-400 text-slate-100 text-xs font-semibold hover:shadow-indigo-500/25 transition group cursor-pointer"
        >
          <div className="w-5 h-5 rounded-full bg-indigo-500/20 border border-indigo-400/40 flex items-center justify-center">
            <Zap className="w-3 h-3 text-indigo-300 animate-pulse" />
          </div>
          <span>Load & Chaos Simulator</span>
          <Badge variant="healthy" className="text-[9px] py-0 px-1 font-mono">
            DEVTOOLS
          </Badge>
          <ChevronUp className="w-3.5 h-3.5 text-slate-400 group-hover:text-slate-200 transition" />
        </button>
      ) : (
        /* Expanded Floating DevTools Drawer */
        <div className="w-[500px] max-h-[85vh] bg-slate-950/95 backdrop-blur-xl border border-slate-800 rounded-2xl shadow-2xl flex flex-col overflow-hidden animate-slide-up">
          {/* Header */}
          <div className="px-4 py-3 border-b border-slate-800 flex items-center justify-between bg-slate-900/60">
            <div className="flex items-center gap-2">
              <div className="w-7 h-7 rounded-lg bg-indigo-950 border border-indigo-500/40 flex items-center justify-center">
                <Cpu className="w-4 h-4 text-indigo-400" />
              </div>
              <div>
                <h3 className="text-xs font-bold text-slate-100 flex items-center gap-1.5">
                  Chronos Load & Chaos Simulator
                  <span className="text-[10px] text-indigo-400 font-mono">v2.0</span>
                </h3>
                <p className="text-[10px] text-slate-400 font-mono truncate max-w-[280px]">
                  Tenant: {activeTenant.name}
                </p>
              </div>
            </div>

            <button
              type="button"
              onClick={() => setIsOpen(false)}
              className="p-1 rounded-md text-slate-400 hover:text-slate-100 hover:bg-slate-800 transition"
              title="Minimize drawer"
            >
              <ChevronDown className="w-4 h-4" />
            </button>
          </div>

          {/* Tab Selector */}
          <div className="grid grid-cols-3 border-b border-slate-800 bg-slate-950 text-xs font-mono">
            <button
              type="button"
              onClick={() => setActiveTab('BURST')}
              className={`py-2 px-3 text-center transition flex items-center justify-center gap-1.5 ${
                activeTab === 'BURST'
                  ? 'border-b-2 border-indigo-500 text-indigo-300 bg-indigo-950/20 font-semibold'
                  : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              <Sparkles className="w-3 h-3 text-indigo-400" />
              20 Burst
            </button>
            <button
              type="button"
              onClick={() => setActiveTab('SKIP_LOCKED')}
              className={`py-2 px-3 text-center transition flex items-center justify-center gap-1.5 ${
                activeTab === 'SKIP_LOCKED'
                  ? 'border-b-2 border-indigo-500 text-indigo-300 bg-indigo-950/20 font-semibold'
                  : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              <CheckCircle2 className="w-3 h-3 text-emerald-400" />
              50 Claims
            </button>
            <button
              type="button"
              onClick={() => setActiveTab('CIRCUIT_BREAKER')}
              className={`py-2 px-3 text-center transition flex items-center justify-center gap-1.5 ${
                activeTab === 'CIRCUIT_BREAKER'
                  ? 'border-b-2 border-indigo-500 text-indigo-300 bg-indigo-950/20 font-semibold'
                  : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              <Flame className="w-3 h-3 text-rose-400" />
              Circuit Trip
            </button>
          </div>

          {/* Content Body */}
          <div className="p-4 overflow-y-auto space-y-4 text-xs font-mono flex-1">
            {/* TAB 1: 20 TICKET BURST */}
            {activeTab === 'BURST' && (
              <div className="space-y-3">
                <div className="p-3 rounded-lg border border-slate-800 bg-slate-900/40">
                  <span className="text-[10px] uppercase font-bold text-slate-400 block mb-1">
                    Chaos Test Description:
                  </span>
                  <p className="text-[11px] text-slate-300 leading-relaxed font-sans">
                    Dispatches 20 tickets rapidly across random priorities (`URGENT`, `HIGH`, `MEDIUM`, `LOW`) and skills (`voice_webrtc`, `messaging_a2p`, `billing`). Watch the War-Room counters update instantly!
                  </p>
                </div>

                <Button
                  onClick={handleSimulateBurst}
                  disabled={isBurstRunning}
                  className="w-full bg-indigo-600 hover:bg-indigo-500 text-white text-xs py-2 flex items-center justify-center gap-2"
                >
                  <Play className={`w-3.5 h-3.5 ${isBurstRunning ? 'animate-spin' : ''}`} />
                  {isBurstRunning
                    ? `Injecting Burst Tickets (${burstProgress}/20)...`
                    : 'Simulate 20 Ticket Burst'}
                </Button>

                {burstError && (
                  <p role="alert" className="p-2 rounded bg-rose-950/40 border border-rose-500/40 text-rose-300 text-[11px]">
                    {burstError}
                  </p>
                )}

                {burstResults.length > 0 && (
                  <div className="space-y-1.5">
                    <div className="flex items-center justify-between text-[11px] text-slate-400">
                      <span>Injected Tickets:</span>
                      <span className="text-emerald-400 font-semibold">{burstResults.length} / 20 Dispatched</span>
                    </div>
                    <div className="max-h-[200px] overflow-y-auto space-y-1 pr-1">
                      {burstResults.map((t) => (
                        <div
                          key={t.id}
                          className="p-1.5 rounded border border-slate-800/80 bg-slate-950 flex items-center justify-between text-[10px]"
                        >
                          <span className="text-slate-200 font-semibold">{t.ticketNumber}</span>
                          <div className="flex items-center gap-1.5">
                            <Badge
                              variant={
                                t.priority === 'URGENT'
                                  ? 'rose'
                                  : t.priority === 'HIGH'
                                  ? 'warning'
                                  : 'outline'
                              }
                              className="text-[9px] py-0 px-1"
                            >
                              {t.priority}
                            </Badge>
                            <span className="text-slate-400">
                              {t.skills.join(',') || 'general'}
                            </span>
                          </div>
                        </div>
                      ))}
                    </div>
                  </div>
                )}
              </div>
            )}

            {/* TAB 2: 50 CONCURRENT CLAIMS (SKIP LOCKED) */}
            {activeTab === 'SKIP_LOCKED' && (
              <div className="space-y-3">
                <div className="p-3 rounded-lg border border-slate-800 bg-slate-900/40">
                  <span className="text-[10px] uppercase font-bold text-slate-400 block mb-1">
                    Concurrency Isolation Test:
                  </span>
                  <p className="text-[11px] text-slate-300 leading-relaxed font-sans">
                    Fires 50 simultaneous `Promise.all` claim requests against the PostgreSQL queue. Verifies that `SELECT ... FOR UPDATE SKIP LOCKED` guarantees zero duplicate claims and zero race conditions.
                  </p>
                </div>

                <Button
                  onClick={handleSimulateConcurrentClaims}
                  disabled={isClaimsRunning}
                  className="w-full bg-emerald-600 hover:bg-emerald-500 text-white text-xs py-2 flex items-center justify-center gap-2"
                >
                  <Cpu className={`w-3.5 h-3.5 ${isClaimsRunning ? 'animate-spin' : ''}`} />
                  {isClaimsRunning ? 'Executing 50 Concurrent Claims...' : 'Test SKIP LOCKED Race Condition (50 Claims)'}
                </Button>

                {claimNote && <p className="text-[10px] text-slate-400">{claimNote}</p>}

                {claimStats && (
                  <div className="space-y-3 animate-fade-in">
                    {/* Metrics Ribbon */}
                    <div className="grid grid-cols-2 gap-2 text-[11px]">
                      <div className="p-2 rounded bg-slate-900 border border-slate-800">
                        <span className="text-slate-400 block text-[10px]">TOTAL FIRED:</span>
                        <span className="text-slate-100 font-bold text-sm">{claimStats.totalFired} simultaneous</span>
                      </div>
                      <div className="p-2 rounded bg-slate-900 border border-slate-800">
                        <span className="text-slate-400 block text-[10px]">TIME ELAPSED:</span>
                        <span className="text-indigo-400 font-bold text-sm">{claimStats.totalDurationMs}ms total</span>
                      </div>
                      <div className="p-2 rounded bg-slate-900 border border-slate-800">
                        <span className="text-slate-400 block text-[10px]">TICKETS CLAIMED:</span>
                        <span className="text-emerald-400 font-bold text-sm">{claimStats.totalClaimed} tickets</span>
                      </div>
                      <div
                        className={`p-2 rounded border ${
                          claimStats.duplicateCollisions === 0
                            ? 'bg-emerald-950/40 border-emerald-500/50'
                            : 'bg-rose-950/40 border-rose-500/60'
                        }`}
                      >
                        <span
                          className={`block text-[10px] font-bold ${
                            claimStats.duplicateCollisions === 0 ? 'text-emerald-300' : 'text-rose-300'
                          }`}
                        >
                          DUPLICATE CLAIMS:
                        </span>
                        <span
                          className={`font-bold text-sm flex items-center gap-1 ${
                            claimStats.duplicateCollisions === 0 ? 'text-emerald-400' : 'text-rose-400'
                          }`}
                        >
                          {claimStats.duplicateCollisions === 0 ? (
                            <CheckCircle2 className="w-3.5 h-3.5" />
                          ) : (
                            <AlertTriangle className="w-3.5 h-3.5" />
                          )}
                          {claimStats.duplicateCollisions === 0
                            ? '0 (no ticket claimed twice)'
                            : `${claimStats.duplicateCollisions} COLLISION(S) DETECTED`}
                        </span>
                      </div>
                      {claimStats.errors > 0 && (
                        <div className="p-2 rounded bg-amber-950/30 border border-amber-500/40 col-span-2">
                          <span className="text-amber-300 block text-[10px] font-bold">FAILED REQUESTS:</span>
                          <span className="text-amber-400 text-[11px]">
                            {claimStats.errors} of {claimStats.totalFired} requests were rejected (hover a rose cell for the
                            reason). They are not counted as claims.
                          </span>
                        </div>
                      )}
                    </div>

                    {/* 50-Cell Visual Claim Grid */}
                    <div>
                      <span className="text-[10px] uppercase text-slate-400 font-bold block mb-1">
                        50-Slot Atomic Claim Matrix:
                      </span>
                      <div className="grid grid-cols-10 gap-1">
                        {claimResults.map((r) => (
                          <div
                            key={r.slot}
                            title={`Slot #${r.slot}: ${r.status} ${r.claimedTicketNumber || ''} ${r.detail ? `- ${r.detail}` : ''} (${r.latencyMs}ms)`}
                            className={`h-5 rounded flex items-center justify-center text-[9px] font-bold transition cursor-default ${
                              r.status === 'CLAIMED'
                                ? 'bg-emerald-500 text-slate-950 shadow-sm'
                                : r.status === 'ERROR'
                                ? 'bg-rose-900/70 text-rose-200'
                                : 'bg-slate-800/60 text-slate-500'
                            }`}
                          >
                            {r.slot}
                          </div>
                        ))}
                      </div>
                      <p className="text-[10px] text-slate-400 mt-1 flex items-center gap-1">
                        <span className="w-2 h-2 rounded bg-emerald-500 inline-block" /> Claimed Ticket
                        <span className="w-2 h-2 rounded bg-slate-800 inline-block ml-2" /> Nothing to claim
                        <span className="w-2 h-2 rounded bg-rose-900 inline-block ml-2" /> Request failed
                      </p>
                    </div>
                  </div>
                )}
              </div>
            )}

            {/* TAB 3: TRIP CIRCUIT BREAKER */}
            {activeTab === 'CIRCUIT_BREAKER' && (
              <div className="space-y-3">
                <div className="p-3 rounded-lg border border-slate-800 bg-slate-900/40">
                  <span className="text-[10px] uppercase font-bold text-slate-400 block mb-1">
                    Circuit Breaker Fault Injection:
                  </span>
                  <p className="text-[11px] text-slate-300 leading-relaxed font-sans">
                    Records 10 consecutive 500-error deliveries against {circuit ? `your endpoint ${hostOf(circuit.url)}` : 'a registered webhook endpoint'} to trip the Redis sliding window from `CLOSED` to `OPEN`. The state shown is read back from Redis.
                  </p>
                </div>

                {circuitError && (
                  <p role="alert" className="p-2 rounded bg-amber-950/40 border border-amber-500/40 text-amber-300 text-[11px]">
                    {circuitError}
                  </p>
                )}

                <div className="flex items-center justify-between p-2.5 rounded-lg border border-slate-800 bg-slate-950">
                  <span className="text-slate-300 text-xs">Live Circuit State:</span>
                  {!circuit ? (
                    <Badge variant="outline" className="text-[10px] py-0.5 px-2 font-bold">
                      UNKNOWN
                    </Badge>
                  ) : circuitTripped ? (
                    <Badge variant="rose" className="text-[10px] py-0.5 px-2 font-bold animate-pulse-glow flex items-center gap-1">
                      <Flame className="w-3 h-3 text-rose-300" />
                      OPEN ({circuitCooldown}s Cooldown)
                    </Badge>
                  ) : circuit.state === 'HALF_OPEN' ? (
                    <Badge variant="warning" className="text-[10px] py-0.5 px-2 font-bold flex items-center gap-1">
                      <ShieldAlert className="w-3 h-3 text-amber-300" />
                      HALF_OPEN (Probing)
                    </Badge>
                  ) : (
                    <Badge variant="healthy" className="text-[10px] py-0.5 px-2 font-bold flex items-center gap-1">
                      <ShieldCheck className="w-3 h-3 text-emerald-300" />
                      CLOSED (Healthy)
                    </Badge>
                  )}
                </div>

                <div className="grid grid-cols-2 gap-2">
                  <Button
                    onClick={handleTripCircuitBreaker}
                    disabled={isTrippingCircuit || circuitTripped || !circuit}
                    className="bg-rose-600 hover:bg-rose-500 text-white text-xs py-2 flex items-center justify-center gap-1.5"
                  >
                    <Flame className="w-3.5 h-3.5" />
                    Trip Circuit (10 Errors)
                  </Button>

                  <Button
                    onClick={handleResetCircuit}
                    disabled={!circuitTripped}
                    variant="outline"
                    className="border-slate-700 text-slate-200 text-xs py-2 flex items-center justify-center gap-1.5"
                  >
                    <RotateCcw className="w-3.5 h-3.5" />
                    Reset to CLOSED
                  </Button>
                </div>

                {circuitLogs.length > 0 && (
                  <div className="p-2.5 rounded bg-slate-950 border border-slate-800 space-y-1 max-h-[140px] overflow-y-auto">
                    <span className="text-[10px] uppercase text-slate-500 font-bold block">
                      Execution Trace:
                    </span>
                    {circuitLogs.map((log, idx) => (
                      <p key={idx} className="text-[10px] text-slate-300">
                        &gt; {log}
                      </p>
                    ))}
                  </div>
                )}
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
