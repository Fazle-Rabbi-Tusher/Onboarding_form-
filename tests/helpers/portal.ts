// Integration helpers: a browser-like client that drives the real gateway handler against the
// real local Auth, REST and Storage services, and real provider identities to sign in with.
import { randomBytes } from 'node:crypto';
import { handle } from '../../netlify/gateway/app.ts';
import { LOCAL_ORIGIN, ensureLocalEnv, stackStatus, type LocalEnv, type StackStatus } from '../../scripts/lib/local.ts';
import { awaitSendWindow, latestCode } from '../../scripts/lib/mail.ts';
import { nextTotp } from '../../scripts/lib/totp.ts';
import { createIdentity, createProviderUser } from '../../scripts/seed-identities.ts';
import { one, sql, tag } from './db.ts';

let cachedStatus: StackStatus | undefined;
let cachedEnv: LocalEnv | undefined;

export async function localStack(): Promise<{ status: StackStatus; env: LocalEnv }> {
  if (!cachedStatus) {
    const status = await stackStatus();
    if (!status) throw new Error('The local stack is not running. Start it with `npm run local:start`.');
    cachedStatus = status;
    // The floor that hides timing differences is kept small so the suite stays quick.
    cachedEnv = { ...(await ensureLocalEnv(status)), PORTAL_AUTH_FLOOR_MS: '30' };
  }
  return { status: cachedStatus, env: cachedEnv as LocalEnv };
}

export interface RealUser {
  id: string;
  email: string;
  name: string;
  factorId: string;
  secret: string;
}

/** A person who exists at the local identity provider with a verified authenticator. */
export async function realUser(name: string, domain: string, options: { reviewer?: string | null; approveBinding?: boolean; profile?: boolean } = {}): Promise<RealUser> {
  const { status } = await localStack();
  const email = `${name.toLowerCase().replace(/[^a-z]+/g, '.')}.${tag()}@${domain}`;
  const created = await createIdentity(status, email);
  if (options.profile !== false) {
    await sql('select portal_fixture.profile($1, $2, $3)', [created.id, email, name]);
    if (options.approveBinding !== false) {
      await sql('select portal_fixture.binding($1, $2, $3)', [created.id, created.factorId, options.reviewer ?? null]);
    }
  }
  return { id: created.id, email, name, factorId: created.factorId, secret: created.secret };
}

export interface ApiReply<T = any> {
  status: number;
  body: T;
  headers: Headers;
  bytes: Uint8Array;
}

export interface CallOptions {
  headers?: Record<string, string>;
  key?: string | false;
  raw?: { type: string; bytes: Uint8Array };
  origin?: string | null;
  csrf?: string | null;
  cookie?: string | null;
}

export function idempotencyKey(): string {
  return randomBytes(18).toString('base64url');
}

/** One browser profile: a cookie jar of one, the in-memory CSRF token and company context. */
export class PortalClient {
  cookie: string | null = null;
  csrf: string | null = null;
  companyId: string | null = null;
  contextVersion: number | null = null;
  readonly env: LocalEnv;
  readonly status: StackStatus;
  /** Each simulated browser arrives from its own documentation-range address. */
  clientIp = `2001:db8::${randomBytes(2).toString('hex')}:${randomBytes(2).toString('hex')}`;

  private constructor(stack: { status: StackStatus; env: LocalEnv }) {
    this.env = stack.env;
    this.status = stack.status;
  }

  static async create(): Promise<PortalClient> {
    return new PortalClient(await localStack());
  }

  async call<T = any>(method: 'GET' | 'POST', path: string, body?: unknown, options: CallOptions = {}): Promise<ApiReply<T>> {
    const headers = new Headers();
    const cookie = options.cookie === undefined ? this.cookie : options.cookie;
    if (cookie) headers.set('Cookie', `__Host-portal=${cookie}`);
    if (method === 'POST') {
      const origin = options.origin === undefined ? LOCAL_ORIGIN : options.origin;
      if (origin !== null) headers.set('Origin', origin);
      const csrf = options.csrf === undefined ? this.csrf : options.csrf;
      if (csrf) headers.set('X-CSRF-Token', csrf);
      if (options.raw) headers.set('Content-Type', options.raw.type);
      else headers.set('Content-Type', 'application/json');
      if (options.key !== false) headers.set('Idempotency-Key', options.key ?? idempotencyKey());
    }
    headers.set('Sec-Fetch-Site', 'same-origin');
    if (this.companyId) headers.set('X-Portal-Company', this.companyId);
    if (this.contextVersion !== null) headers.set('X-Portal-Context', String(this.contextVersion));
    for (const [k, v] of Object.entries(options.headers ?? {})) {
      if (v === '') headers.delete(k);
      else headers.set(k, v);
    }
    const init: RequestInit = { method, headers };
    if (method === 'POST') {
      init.body = options.raw ? (options.raw.bytes as unknown as NonNullable<RequestInit['body']>) : JSON.stringify(body ?? {});
    }
    const response = await handle(new Request(`${LOCAL_ORIGIN}/api${path}`, init), { clientIp: this.clientIp }, this.env as NodeJS.ProcessEnv);
    for (const setCookie of response.headers.getSetCookie()) {
      const match = /^__Host-portal=([^;]*)/.exec(setCookie);
      if (match) this.cookie = match[1] ? match[1] : null;
    }
    const bytes = new Uint8Array(await response.arrayBuffer());
    let parsed: unknown = null;
    if ((response.headers.get('content-type') ?? '').includes('application/json')) {
      try {
        parsed = JSON.parse(new TextDecoder().decode(bytes));
      } catch {
        parsed = null;
      }
    }
    const reply = parsed as Record<string, unknown> | null;
    if (reply && typeof reply.csrf === 'string') this.csrf = reply.csrf;
    if (reply && reply.csrf === null && 'next' in reply) this.csrf = null;
    return { status: response.status, body: parsed as T, headers: response.headers, bytes };
  }

  get<T = any>(path: string, options?: CallOptions): Promise<ApiReply<T>> {
    return this.call<T>('GET', path, undefined, options);
  }

  post<T = any>(path: string, body?: unknown, options?: CallOptions): Promise<ApiReply<T>> {
    return this.call<T>('POST', path, body, options);
  }

  /** Email code step only. Returns the gateway's `next` value. */
  async emailStep(email: string): Promise<string> {
    const since = await awaitSendWindow(email);
    const asked = await this.post('/auth/code', { email });
    if (asked.status !== 200) throw new Error(`code request failed: ${asked.status}`);
    const code = await latestCode(this.status.mailUrl, email, since);
    const verified = await this.post('/auth/verify', { code });
    if (verified.status !== 200) throw new Error(`code verification failed: ${verified.status}`);
    return verified.body.next as string;
  }

  /** Full sign-in: email code, then authenticator. Loads the active company context. */
  async signIn(user: { email: string; secret: string }): Promise<void> {
    const next = await this.emailStep(user.email);
    if (next !== 'challenge') throw new Error(`unexpected step after the email code: ${next}`);
    const done = await this.post('/auth/factor/verify', { code: await nextTotp(user.secret) });
    if (done.status !== 200 || done.body.next !== 'active') throw new Error(`authenticator step failed: ${done.status}`);
    await this.refreshContext();
  }

  async refreshContext(): Promise<any> {
    const me = await this.get('/me');
    if (me.status !== 200) throw new Error(`/me failed: ${me.status}`);
    this.companyId = me.body.context?.companyId ?? null;
    this.contextVersion = me.body.contextVersion ?? null;
    return me.body;
  }

  async selectCompany(companyId: string | null, kind: 'member' | 'control' | 'support' = 'member'): Promise<ApiReply> {
    const reply = await this.post('/context/select', { companyId, kind });
    if (reply.status === 200) {
      this.companyId = reply.body.companyId;
      this.contextVersion = reply.body.contextVersion;
    }
    return reply;
  }

  /** Re-checks the authenticator so step-up-gated actions can proceed. */
  async stepUp(user: { secret: string }): Promise<void> {
    const reply = await this.post('/auth/step-up', { code: await nextTotp(user.secret) });
    if (reply.status !== 200) throw new Error(`step-up failed: ${reply.status}`);
  }
}

export interface RealWorld {
  domain: string;
  company: string;
  op1: RealUser;
  op2: RealUser;
  tech: RealUser;
  requester: RealUser;
  approver: RealUser;
  admin: RealUser;
  auditor: RealUser;
  products: { bluebeam: string; vpn: string };
  employees: { maya: string };
}

/** A synthetic client whose people can really sign in through the local identity service. */
export async function makeRealWorld(options: { ticketMode?: 'on_approval' | 'on_submission' } = {}): Promise<RealWorld> {
  const t = tag();
  const domain = `client-${t}.example`;
  const ict = `ict-${t}.example`;
  const op1 = await realUser('Olivia Operator', ict);
  const op2 = await realUser('Oscar Operator', ict, { reviewer: op1.id });
  await sql('select portal_fixture.operator($1), portal_fixture.operator($2)', [op1.id, op2.id]);
  const prefix = `R${[...t.slice(0, 4)].map((c) => String.fromCharCode(65 + (parseInt(c, 16) % 26))).join('')}`;
  const company = await one<string>('select portal_fixture.company($1, $2, $3)', [
    JSON.stringify({ name: `Real Client ${t}`, domain, timeZone: 'Australia/Sydney', prefix, ticketMode: options.ticketMode ?? 'on_approval' }),
    op1.id,
    op2.id,
  ]);
  const mk = (name: string, d: string) => realUser(name, d, { reviewer: op1.id });
  const tech = await mk('Taylor Technician', ict);
  const requester = await mk('Riley Requester', domain);
  const approver = await mk('Avery Approver', domain);
  const admin = await mk('Alex Admin', domain);
  const auditor = await mk('Audrey Auditor', domain);
  const member = (u: RealUser, roles: string[], authorities: string[] | null = null) =>
    sql('select portal_fixture.member($1, $2, $3, $4, $5, $6)', [company, u.id, roles, authorities, op1.id, op2.id]);
  await member(tech, ['technician'], ['stock.reconcile']);
  await member(requester, ['requester']);
  await member(approver, ['approver'], ['approve.purchase', 'export.bulk']);
  await member(admin, ['company_admin']);
  await member(auditor, ['auditor'], ['audit.export']);
  const bluebeam = await one<string>('select portal_fixture.product($1, $2, $3, $4, $5, $6, $7, $8)', [company, 'Bluebeam', 'BB-COMPLETE', 'Bluebeam Complete', 'bluebeam', 'seat', 100, 92]);
  const vpn = await one<string>('select portal_fixture.product($1, $2, $3, $4, $5, $6, $7, $8)', [company, 'IC Technology', 'VPN', 'Remote access VPN', 'custom', 'unlimited', null, null]);
  const maya = await one<string>('select portal_fixture.employee($1, $2, $3, $4, $5, $6, $7)', [company, 'E1001', 'Maya', 'Thornton', `maya.thornton@${domain}`, 'Architect', 'Design']);
  return { domain, company, op1, op2, tech, requester, approver, admin, auditor, products: { bluebeam, vpn }, employees: { maya } };
}

/** An invited-style person: known to the identity provider and the portal, no authenticator yet. */
export async function newcomer(name: string, domain: string): Promise<{ id: string; email: string; name: string }> {
  const { status } = await localStack();
  const email = `${name.toLowerCase().replace(/[^a-z]+/g, '.')}.${tag()}@${domain}`;
  const id = await createProviderUser(status, email);
  await sql('select portal_fixture.profile($1, $2, $3)', [id, email, name]);
  return { id, email, name };
}
