// Looking a person up in a client's Microsoft 365, read-only, through ICTechnology's CIPP.
//
// CIPP already reaches every client tenant (GDAP), so the portal needs no access of its own to
// any client. It signs in to the CIPP API with an API client's credentials and sends one
// ListGraphBulkRequest holding a handful of Microsoft Graph reads (GET only).
//
// CIPP documents authentication and ListGraphBulkRequest, but not the exact shape of its reply,
// so the reply is read defensively: see readBulk(). Check it against your instance's
// /openapi.json when connecting (docs/OPERATIONS.md).
//
// Errors carry a short code only: never a token, the secret or CIPP's response body.
import type { PersonLookup } from '../../shared/runbooks.ts';

export interface CippSettings {
  /** https://cipp.example.com (the API is under /api). */
  url: string;
  /** The tenant where the CIPP API client's app registration lives. */
  tenantId: string;
  clientId: string;
  clientSecret: string;
  scope: string;
}

export class LookupError extends Error {
  readonly code: string;
  constructor(code: string) {
    super(code);
    this.name = 'LookupError';
    this.code = code;
  }
}

type Fetch = typeof fetch;

export interface CippOptions {
  fetch?: Fetch;
  now?: () => number;
  /** The most one lookup may take, sign-in included: well inside the function time limit. */
  budgetMs?: number;
}

const LOGIN = 'https://login.microsoftonline.com';
const LOOKUP_BUDGET_MS = 8_000;
const EARLY_MS = 5 * 60_000;
const MAX_GROUPS = 200;
const MAX_DEVICES = 50;

const discard = async (response: Response): Promise<void> => {
  await response.body?.cancel().catch(() => undefined);
};
const timedOut = (error: unknown): boolean => error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError');

/** Common licence SKUs by their part number; anything else is shown as Microsoft names it. */
const SKU_NAMES: Record<string, string> = {
  O365_BUSINESS_ESSENTIALS: 'Microsoft 365 Business Basic',
  O365_BUSINESS_PREMIUM: 'Microsoft 365 Business Standard',
  SPB: 'Microsoft 365 Business Premium',
  O365_BUSINESS: 'Microsoft 365 Apps for business',
  OFFICESUBSCRIPTION: 'Microsoft 365 Apps for enterprise',
  SPE_E3: 'Microsoft 365 E3',
  SPE_E5: 'Microsoft 365 E5',
  SPE_F1: 'Microsoft 365 F3',
  ENTERPRISEPACK: 'Office 365 E3',
  ENTERPRISEPREMIUM: 'Office 365 E5',
  STANDARDPACK: 'Office 365 E1',
  EXCHANGESTANDARD: 'Exchange Online (Plan 1)',
  EXCHANGEENTERPRISE: 'Exchange Online (Plan 2)',
  EXCHANGEARCHIVE_ADDON: 'Exchange Online Archiving',
  AAD_PREMIUM: 'Microsoft Entra ID P1',
  AAD_PREMIUM_P2: 'Microsoft Entra ID P2',
  EMS: 'Enterprise Mobility + Security E3',
  INTUNE_A: 'Microsoft Intune Plan 1',
  POWER_BI_STANDARD: 'Power BI (free)',
  POWER_BI_PRO: 'Power BI Pro',
  PROJECTPROFESSIONAL: 'Project Plan 3',
  VISIOCLIENT: 'Visio Plan 2',
  FLOW_FREE: 'Power Automate (free)',
  TEAMS_EXPLORATORY: 'Teams Exploratory',
  MCOEV: 'Teams Phone Standard',
  MCOPSTN1: 'Teams Domestic Calling Plan',
};

export const skuName = (part: string): string => SKU_NAMES[part] ?? part;

const str = (value: unknown, max = 200): string | null => (typeof value === 'string' && value.trim() ? value.trim().slice(0, max) : null);
const obj = (value: unknown): Record<string, unknown> => (value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {});
const list = (value: unknown): unknown[] => {
  if (Array.isArray(value)) return value;
  const inner = obj(value).value;
  return Array.isArray(inner) ? inner : [];
};

function groupKind(group: Record<string, unknown>): string {
  if (String(group['@odata.type'] ?? '').endsWith('directoryRole')) return 'Admin role';
  const types = Array.isArray(group.groupTypes) ? group.groupTypes : [];
  if (types.includes('Unified')) return 'Microsoft 365 group';
  if (group.mailEnabled === true && group.securityEnabled === true) return 'Mail-enabled security group';
  if (group.mailEnabled === true) return 'Distribution list';
  return 'Security group';
}

/** One Graph read in the bulk request: its id, and the path under graph.microsoft.com/v1.0. */
export function bulkRequests(email: string): Array<{ id: string; method: 'GET'; url: string }> {
  const user = `/users/${encodeURIComponent(email)}`;
  return [
    { id: 'user', method: 'GET', url: `${user}?$select=displayName,userPrincipalName,accountEnabled,jobTitle,department,createdDateTime` },
    // Separate: reading sign-in activity needs Entra ID P1 and its own permission.
    { id: 'signin', method: 'GET', url: `${user}?$select=signInActivity` },
    { id: 'licences', method: 'GET', url: `${user}/licenseDetails?$select=skuPartNumber` },
    { id: 'groups', method: 'GET', url: `${user}/memberOf?$select=displayName,groupTypes,mailEnabled,securityEnabled&$top=${MAX_GROUPS}` },
    { id: 'devices', method: 'GET', url: `${user}/managedDevices?$select=deviceName,operatingSystem,complianceState,lastSyncDateTime,serialNumber&$top=${MAX_DEVICES}` },
    { id: 'drive', method: 'GET', url: `${user}/drive?$select=quota` },
    { id: 'manager', method: 'GET', url: `${user}/manager?$select=displayName,mail` },
  ];
}

interface Part {
  status: number;
  body: unknown;
}

/**
 * CIPP's reply, read defensively: a list of {id, status, body} items, either bare or inside
 * Results / results / responses. An item without a status but with a body counts as 200.
 */
export function readBulk(reply: unknown): Map<string, Part> {
  const record = obj(reply);
  const items = Array.isArray(reply) ? reply
    : [record.Results, record.results, record.responses].find(Array.isArray) as unknown[] | undefined;
  if (!items) throw new LookupError('cipp_bad_response');
  const parts = new Map<string, Part>();
  for (const raw of items) {
    const item = obj(raw);
    const id = str(item.id ?? item.Id, 40);
    if (!id) continue;
    const status = typeof item.status === 'number' ? item.status : typeof item.Status === 'number' ? item.Status : 200;
    parts.set(id, { status, body: item.body ?? item.Body ?? null });
  }
  return parts;
}

/** The person as the portal stores and shows them, built from the Graph reads. */
export function toLookup(parts: Map<string, Part>): PersonLookup {
  const ok = (id: string): unknown => {
    const part = parts.get(id);
    return part && part.status >= 200 && part.status < 300 ? part.body : undefined;
  };
  const missing: string[] = [];
  const userPart = parts.get('user');
  if (!userPart || userPart.status === 404) {
    return {
      found: false, displayName: null, userPrincipalName: null, accountEnabled: null, jobTitle: null, department: null, createdAt: null,
      lastSignIn: null, manager: null, licences: [], groups: [], devices: [], oneDriveUsedBytes: null, missing: userPart ? [] : ['account'],
    };
  }
  const user = obj(ok('user'));
  if (ok('user') === undefined) missing.push('account');
  const signin = ok('signin');
  if (signin === undefined) missing.push('last sign-in');
  const licences = ok('licences');
  if (licences === undefined) missing.push('licences');
  const groups = ok('groups');
  if (groups === undefined) missing.push('groups');
  const devices = ok('devices');
  if (devices === undefined) missing.push('devices');
  const drive = ok('drive');
  // No OneDrive yet is a 404, which is an answer rather than a gap.
  if (drive === undefined && parts.get('drive')?.status !== 404) missing.push('OneDrive');
  const managerPart = parts.get('manager');
  const manager = ok('manager');
  if (manager === undefined && managerPart?.status !== 404) missing.push('manager');

  const used = obj(obj(drive).quota).used;
  return {
    found: true,
    displayName: str(user.displayName),
    userPrincipalName: str(user.userPrincipalName, 254),
    accountEnabled: typeof user.accountEnabled === 'boolean' ? user.accountEnabled : null,
    jobTitle: str(user.jobTitle),
    department: str(user.department),
    createdAt: str(user.createdDateTime, 40),
    lastSignIn: str(obj(obj(signin).signInActivity).lastSignInDateTime, 40),
    manager: manager === undefined ? null : (() => {
      const m = obj(manager);
      const name = str(m.displayName);
      return name ? { name, email: str(m.mail, 254) } : null;
    })(),
    licences: [...new Set(list(licences).map((item) => str(obj(item).skuPartNumber, 80)).filter((item): item is string => !!item).map(skuName))].sort(),
    groups: list(groups).slice(0, MAX_GROUPS).map((item) => obj(item))
      .map((group) => ({ name: str(group.displayName) ?? '(no name)', kind: groupKind(group) }))
      .sort((a, b) => a.kind.localeCompare(b.kind) || a.name.localeCompare(b.name)),
    devices: list(devices).slice(0, MAX_DEVICES).map((item) => obj(item)).map((device) => ({
      name: str(device.deviceName) ?? '(no name)',
      os: str(device.operatingSystem, 60) ?? 'Unknown',
      compliance: str(device.complianceState, 40) ?? 'unknown',
      lastSync: str(device.lastSyncDateTime, 40),
      serial: str(device.serialNumber, 80),
    })),
    oneDriveUsedBytes: typeof used === 'number' && used >= 0 ? used : null,
    missing,
  };
}

export function createCippLookup(settings: CippSettings, options: CippOptions = {}) {
  const fetchImpl = options.fetch ?? fetch;
  const now = options.now ?? Date.now;
  const budgetMs = options.budgetMs ?? LOOKUP_BUDGET_MS;
  let token: { value: string; until: number } | null = null;
  const left = (deadline: number): number => deadline - Date.now();

  async function accessToken(deadline: number): Promise<string> {
    if (token && token.until > now()) return token.value;
    const body = new URLSearchParams({
      client_id: settings.clientId, client_secret: settings.clientSecret, scope: settings.scope, grant_type: 'client_credentials',
    });
    let response: Response;
    try {
      response = await fetchImpl(`${LOGIN}/${encodeURIComponent(settings.tenantId)}/oauth2/v2.0/token`, {
        method: 'POST', body, headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, signal: AbortSignal.timeout(left(deadline)),
      });
    } catch (error) {
      throw new LookupError(timedOut(error) ? 'cipp_timeout' : 'cipp_token_unreachable');
    }
    if (!response.ok) {
      await discard(response);
      throw new LookupError(`cipp_token_${response.status}`);
    }
    const parsed = (await response.json().catch(() => ({}))) as { access_token?: string; expires_in?: number };
    if (typeof parsed.access_token !== 'string' || !parsed.access_token) throw new LookupError('cipp_token_invalid');
    const lifetime = (typeof parsed.expires_in === 'number' ? parsed.expires_in : 3600) * 1000;
    token = { value: parsed.access_token, until: now() + Math.max(lifetime - EARLY_MS, 60_000) };
    return token.value;
  }

  return {
    async lookup(tenant: string, email: string): Promise<PersonLookup> {
      const deadline = Date.now() + budgetMs;
      const bearer = await accessToken(deadline);
      if (left(deadline) <= 0) throw new LookupError('cipp_timeout');
      let response: Response;
      try {
        response = await fetchImpl(`${settings.url}/api/ListGraphBulkRequest`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${bearer}`, 'Content-Type': 'application/json', Accept: 'application/json' },
          body: JSON.stringify({ tenantFilter: tenant, requests: bulkRequests(email) }),
          redirect: 'error',
          signal: AbortSignal.timeout(left(deadline)),
        });
      } catch (error) {
        throw new LookupError(timedOut(error) ? 'cipp_timeout' : 'cipp_unreachable');
      }
      if (response.status === 401) token = null;
      if (!response.ok) {
        await discard(response);
        throw new LookupError(`cipp_${response.status}`);
      }
      let reply: unknown;
      try {
        reply = await response.json();
      } catch (error) {
        throw new LookupError(timedOut(error) ? 'cipp_timeout' : 'cipp_bad_response');
      }
      return toLookup(readBulk(reply));
    },
  };
}

/**
 * Local development's stand-in: made-up details shaped like a real lookup, so the screens can be
 * tried without reaching any client. An address starting "nobody" is "not found".
 */
export function sampleLookup(email: string): PersonLookup {
  const local = email.split('@')[0] ?? '';
  if (local.startsWith('nobody')) return toLookup(new Map([['user', { status: 404, body: null }]]));
  const name = local.split(/[._-]+/).filter(Boolean).map((part) => part[0]?.toUpperCase() + part.slice(1)).join(' ') || 'Sample Person';
  const seed = [...email].reduce((sum, ch) => sum + ch.charCodeAt(0), 0);
  const day = (offset: number) => new Date(Date.UTC(2026, 11, 16) - offset * 86_400_000).toISOString();
  return toLookup(new Map<string, Part>([
    ['user', { status: 200, body: { displayName: name, userPrincipalName: email, accountEnabled: true, jobTitle: 'Accounts Officer', department: 'Finance', createdDateTime: '2023-03-06T23:10:00Z' } }],
    ['signin', { status: 200, body: { signInActivity: { lastSignInDateTime: day(1) } } }],
    ['licences', { status: 200, body: { value: [{ skuPartNumber: 'SPB' }, { skuPartNumber: 'EXCHANGEARCHIVE_ADDON' }] } }],
    ['groups', { status: 200, body: { value: [
      { displayName: 'All Staff', groupTypes: [], mailEnabled: true, securityEnabled: false },
      { displayName: 'Finance Team', groupTypes: ['Unified'], mailEnabled: true, securityEnabled: false },
      { displayName: 'SG-Finance-Files', groupTypes: [], mailEnabled: false, securityEnabled: true },
      { displayName: 'Xero Users', groupTypes: [], mailEnabled: false, securityEnabled: true },
    ] } }],
    ['devices', { status: 200, body: { value: [
      { deviceName: `LT-${String(seed % 1000).padStart(3, '0')}`, operatingSystem: 'Windows', complianceState: 'compliant', lastSyncDateTime: day(0), serialNumber: `PF${seed}X` },
      { deviceName: `${name.split(' ')[0] ?? 'Their'}’s iPhone`, operatingSystem: 'iOS', complianceState: 'compliant', lastSyncDateTime: day(2), serialNumber: null },
    ] } }],
    ['drive', { status: 200, body: { quota: { used: (seed % 40 + 3) * 1_073_741_824 } } }],
    ['manager', { status: 200, body: { displayName: 'Jordan Lee', mail: `jordan.lee@${email.split('@')[1] ?? 'example.com'}` } }],
  ]));
}
