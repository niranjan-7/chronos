import { Tenant } from '../types/tenant';

export const DEFAULT_TENANTS: Tenant[] = [
  {
    id: 'a03a3200-b6ed-4314-b1d5-a24099a62f9a',
    name: 'Acme Corp',
    slug: 'acme-corp',
    personas: [
      {
        id: '00000000-0000-4000-8000-000000000001',
        name: 'Alex Rivera (Admin)',
        email: 'alex.rivera@acme.corp',
        role: 'ADMIN',
        status: 'ONLINE',
        avatar: 'AR',
      },
      {
        id: '00000000-0000-4000-8000-000000000002',
        name: 'Sarah Chen (Tier-3 WebRTC)',
        email: 'sarah.chen@acme.corp',
        role: 'AGENT',
        status: 'ONLINE',
        avatar: 'SC',
        skills: ['voice_webrtc', 'messaging_a2p'],
        skillsDetailed: [
          { name: 'voice_webrtc', proficiency: 5 },
          { name: 'messaging_a2p', proficiency: 4 },
        ],
        maxCapacity: 5,
      },
      {
        id: '00000000-0000-4000-8000-000000000003',
        name: 'David Kim (Billing & API)',
        email: 'david.kim@acme.corp',
        role: 'AGENT',
        status: 'BUSY',
        avatar: 'DK',
        skills: ['rest_api', 'billing'],
        skillsDetailed: [
          { name: 'rest_api', proficiency: 5 },
          { name: 'billing', proficiency: 4 },
        ],
        maxCapacity: 4,
      },
    ],
  },
  {
    id: 'b12b4300-c7fe-4425-a2e6-b35100b73e0b',
    name: 'Stark Industries',
    slug: 'stark-industries',
    personas: [
      {
        id: '00000000-0000-4000-8000-000000000010',
        name: 'Tony Stark (Admin)',
        email: 'tony@stark.corp',
        role: 'ADMIN',
        status: 'ONLINE',
        avatar: 'TS',
      },
      {
        id: '00000000-0000-4000-8000-000000000011',
        name: 'Peter Parker (Support Specialist)',
        email: 'peter@stark.corp',
        role: 'AGENT',
        status: 'ONLINE',
        avatar: 'PP',
        skills: ['voice_webrtc', 'rest_api'],
        skillsDetailed: [
          { name: 'voice_webrtc', proficiency: 4 },
          { name: 'rest_api', proficiency: 5 },
        ],
        maxCapacity: 5,
      },
    ],
  },
  {
    id: 'c23c5400-d8fe-4536-a3f7-c46211c84f1c',
    name: 'Globex Corp',
    slug: 'globex-corp',
    personas: [
      {
        id: '00000000-0000-4000-8000-000000000020',
        name: 'Hank Scorpio (Executive)',
        email: 'hank@globex.corp',
        role: 'ADMIN',
        status: 'ONLINE',
        avatar: 'HS',
      },
      {
        id: '00000000-0000-4000-8000-000000000021',
        name: 'Homer Simpson (Field Agent)',
        email: 'homer@globex.corp',
        role: 'AGENT',
        status: 'ONLINE',
        avatar: 'HM',
        skills: ['messaging_a2p'],
        skillsDetailed: [{ name: 'messaging_a2p', proficiency: 3 }],
        maxCapacity: 3,
      },
    ],
  },
];

/**
 * Requests an access token from the Chronos API. The server verifies the user exists in the tenant and
 * signs the JWT; no secret ever reaches the browser. Works only while the API has AUTH_DEV_LOGIN=true
 * (non-production); real deployments should post credentials to /auth/login instead.
 */
export async function fetchAccessToken(tenantId: string, userId: string): Promise<string> {
  const base = process.env.NEXT_PUBLIC_API_URL || 'http://localhost:3000';
  const res = await fetch(`${base}/auth/dev-token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ tenantId, userId }),
  });
  if (!res.ok) {
    throw new Error(`Token request failed (${res.status})`);
  }
  const data = (await res.json()) as { accessToken: string };
  return data.accessToken;
}
