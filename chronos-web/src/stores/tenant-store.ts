import { create } from 'zustand';
import { DEFAULT_TENANTS, fetchAccessToken } from '../lib/tokens';
import { AgentStatus, Persona, Tenant, TenantContextState } from '../types/tenant';
import { apiClient, updateApiClientContext } from '../lib/api-client';

/**
 * Fetches a server-issued token. On failure the active context is left unchanged (switching without a
 * valid token would only produce 401s) and the error is surfaced via `authError` instead of an unhandled
 * promise rejection.
 */
async function tryFetchToken(tenantId: string, userId: string): Promise<string | null> {
  try {
    return await fetchAccessToken(tenantId, userId);
  } catch (err) {
    console.error('[tenant-store] Could not obtain an access token:', err);
    return null;
  }
}

function errorMessage(err: unknown, fallback: string): string {
  const message = (err as { response?: { data?: { message?: string | string[] } } })?.response?.data?.message;
  if (Array.isArray(message)) return message.join(', ');
  return message || fallback;
}

/**
 * The persona list is static demo metadata, but an agent's availability is real state kept by the API (it
 * drives routing). After signing in, take the status from the server so a reload shows what routing sees.
 * Requires the API client to already hold the new token.
 */
async function withServerStatus(persona: Persona): Promise<Persona> {
  try {
    const { data } = await apiClient.get<{ status?: string }>('/users/me');
    const s = data?.status;
    if (s === 'ONLINE' || s === 'BUSY' || s === 'OFFLINE') return { ...persona, status: s };
    if (s === 'AWAY') return { ...persona, status: 'BUSY' }; // the UI has no AWAY state
  } catch {
    /* keep the demo default */
  }
  return persona;
}

export const useTenantStore = create<TenantContextState>((set, get) => {
  const initialTenant = DEFAULT_TENANTS[0];
  const initialPersona = initialTenant.personas[0];

  return {
    activeTenant: initialTenant,
    activePersona: initialPersona,
    token: '',
    authError: null,
    statusError: null,

    setTenant: async (tenant: Tenant) => {
      const currentPersona = get().activePersona;
      const persona =
        tenant.personas.find((p) => p.role === currentPersona.role) ||
        tenant.personas[0];

      const token = await tryFetchToken(tenant.id, persona.id);
      if (!token) {
        set({ authError: 'Could not sign in to the selected tenant.' });
        return;
      }
      updateApiClientContext(tenant.id, token);
      const live = await withServerStatus(persona);

      set({
        activeTenant: tenant,
        activePersona: live,
        token,
        authError: null,
        statusError: null,
      });
    },

    setPersona: async (persona: Persona) => {
      const activeTenant = get().activeTenant;
      const token = await tryFetchToken(activeTenant.id, persona.id);
      if (!token) {
        set({ authError: 'Could not sign in as the selected persona.' });
        return;
      }
      updateApiClientContext(activeTenant.id, token);
      const live = await withServerStatus(persona);

      set({
        activePersona: live,
        token,
        authError: null,
        statusError: null,
      });
    },

    /**
     * Changes the signed-in agent's availability for real (PATCH /routing/agents/:id/status). The toggle updates
     * immediately, and is rolled back with an error message if the API refuses; it never pretends to succeed.
     */
    setAgentStatus: async (status: AgentStatus) => {
      const persona = get().activePersona;
      const previous = persona.status;
      set({ activePersona: { ...persona, status }, statusError: null });
      try {
        await apiClient.patch(`/routing/agents/${persona.id}/status`, { status });
      } catch (err) {
        // only undo if the user is still on the same persona
        if (get().activePersona.id === persona.id) {
          set({
            activePersona: { ...get().activePersona, status: previous },
            statusError: errorMessage(err, 'Could not update your status.'),
          });
        }
      }
    },

    switchTenantAndPersona: async (tenant: Tenant, persona?: Persona) => {
      const targetPersona = persona || tenant.personas[0];
      const token = await tryFetchToken(tenant.id, targetPersona.id);
      if (!token) {
        set({ authError: 'Could not sign in to the selected tenant.' });
        return;
      }
      updateApiClientContext(tenant.id, token);
      const live = await withServerStatus(targetPersona);

      set({
        activeTenant: tenant,
        activePersona: live,
        token,
        authError: null,
        statusError: null,
      });
    },
  };
});
