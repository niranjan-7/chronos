import { create } from 'zustand';
import { DEFAULT_TENANTS, fetchAccessToken } from '../lib/tokens';
import { Persona, Tenant, TenantContextState } from '../types/tenant';
import { updateApiClientContext } from '../lib/api-client';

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

export const useTenantStore = create<TenantContextState>((set, get) => {
  const initialTenant = DEFAULT_TENANTS[0];
  const initialPersona = initialTenant.personas[0];

  return {
    activeTenant: initialTenant,
    activePersona: initialPersona,
    token: '',
    authError: null,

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

      set({
        activeTenant: tenant,
        activePersona: persona,
        token,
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

      set({
        activePersona: persona,
        token,
      });
    },

    setAgentStatus: (status) => {
      const currentPersona = get().activePersona;
      set({
        activePersona: {
          ...currentPersona,
          status,
        },
      });
    },

    switchTenantAndPersona: async (tenant: Tenant, persona?: Persona) => {
      const targetPersona = persona || tenant.personas[0];
      const token = await tryFetchToken(tenant.id, targetPersona.id);
      if (!token) {
        set({ authError: 'Could not sign in to the selected tenant.' });
        return;
      }
      updateApiClientContext(tenant.id, token);

      set({
        activeTenant: tenant,
        activePersona: targetPersona,
        token,
      });
    },
  };
});
