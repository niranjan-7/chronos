export type UserRole = 'ADMIN' | 'AGENT' | 'DISPATCHER';

export type AgentStatus = 'ONLINE' | 'BUSY' | 'OFFLINE';

export interface PersonaSkill {
  name: string;
  proficiency: number; // 1 to 5
}

export interface Persona {
  id: string;
  name: string;
  email: string;
  role: UserRole;
  avatar?: string;
  status?: AgentStatus;
  skills?: string[];
  skillsDetailed?: PersonaSkill[];
  maxCapacity?: number;
}

export interface Tenant {
  id: string;
  name: string;
  slug: string;
  personas: Persona[];
}

export interface TenantContextState {
  activeTenant: Tenant;
  activePersona: Persona;
  token: string;
  /** Set when the API could not issue a token for the last switch; cleared on success. */
  authError: string | null;
  /** Set when the API refused the last availability change (the toggle is rolled back). */
  statusError: string | null;
  setTenant: (tenant: Tenant) => Promise<void>;
  setPersona: (persona: Persona) => Promise<void>;
  setAgentStatus: (status: AgentStatus) => Promise<void>;
  switchTenantAndPersona: (tenant: Tenant, persona?: Persona) => Promise<void>;
}
