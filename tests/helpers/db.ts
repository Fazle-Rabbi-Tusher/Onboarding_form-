// Database test helpers. They talk to the local Supabase Postgres only and act through the
// same roles the running system uses: `authenticated` with JWT claims for api.*,
// `portal_gateway` for gateway_api.* and `portal_worker` for worker_api.*.
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import pg from 'pg';

const DEFAULT_URL = 'postgresql://supabase_admin:postgres@127.0.0.1:54322/postgres';

export function localDatabaseUrl(): string {
  const url = process.env.PORTAL_TEST_DB_URL ?? DEFAULT_URL;
  const host = new URL(url).hostname;
  if (host !== '127.0.0.1' && host !== 'localhost' && host !== '::1') {
    throw new Error('Database tests run against the local stack only; refusing a non-local host.');
  }
  return url;
}

let poolRef: pg.Pool | undefined;

export function pool(): pg.Pool {
  poolRef ??= new pg.Pool({ connectionString: localDatabaseUrl(), max: 12 });
  return poolRef;
}

// Companies created by this process. They are retired when the pool closes so that repeated
// runs do not leave an ever-growing set of live tenants (and queued deliveries) behind for the
// platform-wide worker functions to walk. Only data this process created is touched.
const createdCompanies = new Set<string>();

export function trackCompany(id: string): void {
  createdCompanies.add(id);
}

/** Cancels unfinished deliveries of the given synthetic companies and marks them as exited. */
export async function retireCompanies(ids: string[]): Promise<void> {
  if (ids.length === 0) return;
  for (const id of ids) createdCompanies.delete(id);
  const db = pool();
  await db.query(
    `update portal.outbox_events set state = 'cancelled', lease_until = null, lease_owner = null
      where company_id = any($1::uuid[]) and state in ('pending', 'claimed', 'unknown', 'needs_review')`,
    [ids],
  );
  await db.query(
    `update portal.companies set state = 'exited', delivery_paused = true
      where id = any($1::uuid[]) and state <> 'exited'`,
    [ids],
  );
}

export async function closePool(): Promise<void> {
  if (poolRef) {
    try {
      await retireCompanies([...createdCompanies]);
    } finally {
      await poolRef.end();
      poolRef = undefined;
    }
  }
}

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly detail: string | null;
  constructor(status: number, code: string, detail: string | null) {
    super(`${status} ${code}${detail ? ` (${detail})` : ''}`);
    this.status = status;
    this.code = code;
    this.detail = detail;
  }
}

function convert(error: unknown): unknown {
  const e = error as { code?: string; message?: string; detail?: string };
  if (typeof e.code === 'string' && /^PT\d{3}$/.test(e.code)) {
    return new ApiError(Number(e.code.slice(2)), e.message ?? '', e.detail ?? null);
  }
  if (e.code === '42501') {
    return new ApiError(403, 'permission_denied', e.message ?? null);
  }
  return error;
}

/** Runs a statement as the local superuser. Fixture set-up and assertions only. */
export async function sql<T extends pg.QueryResultRow = pg.QueryResultRow>(
  text: string,
  params: unknown[] = [],
): Promise<T[]> {
  const result = await pool().query<T>(text, params);
  return result.rows;
}

export async function one<T = unknown>(text: string, params: unknown[] = []): Promise<T> {
  const rows = await pool().query({ text, values: params, rowMode: 'array' });
  return (rows.rows[0] as unknown[] | undefined)?.[0] as T;
}

function encode(value: unknown): unknown {
  if (value === null || value === undefined) return null;
  if (Buffer.isBuffer(value)) return value;
  if (typeof value === 'object') return JSON.stringify(value);
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return value;
}

export interface TestUser {
  id: string;
  email: string;
  factorId: string;
  name: string;
}

export interface Actor {
  user: TestUser;
  sid: string;
  handle: Buffer;
  companyId: string | null;
  ctx: { companyId: string | null; contextVersion: number };
  claims: Record<string, unknown>;
}

export function tag(): string {
  return randomBytes(4).toString('hex');
}

/** A provider user with a portal profile and an approved authenticator binding. */
export async function newUser(name: string, domain: string, reviewer: string | null = null): Promise<TestUser> {
  const id = randomUUID();
  const factorId = randomUUID();
  const email = `${name.toLowerCase().replace(/[^a-z]+/g, '.')}.${tag()}@${domain}`;
  await sql(
    `insert into auth.users (instance_id, id, aud, role, email, email_confirmed_at, created_at, updated_at,
       raw_app_meta_data, raw_user_meta_data)
     values ('00000000-0000-0000-0000-000000000000', $1, 'authenticated', 'authenticated', $2, now(), now(), now(),
       '{"provider":"email","providers":["email"]}', '{}')`,
    [id, email],
  );
  await sql('select portal_fixture.profile($1, $2, $3)', [id, email, name]);
  await sql('select portal_fixture.binding($1, $2, $3)', [id, factorId, reviewer]);
  return { id, email, factorId, name };
}

/** An active, step-up-fresh portal session, as after email code and authenticator sign-in. */
export async function signIn(
  user: TestUser,
  companyId: string | null,
  kind: 'member' | 'control' | 'support' = 'member',
  grantId: string | null = null,
): Promise<Actor> {
  const sid = await one<string>('select portal_fixture.session($1, $2, $3, null, $4)', [user.id, companyId, kind, grantId]);
  const handle = await one<Buffer>('select handle_digest from portal_private.sessions where provider_session_id = $1', [sid]);
  return {
    user,
    sid,
    handle,
    companyId,
    ctx: { companyId, contextVersion: 1 },
    claims: { sub: user.id, session_id: sid, aal: 'aal2', role: 'authenticated', email: user.email },
  };
}

async function callAs<T>(role: string, claims: Record<string, unknown> | null, text: string, params: unknown[]): Promise<T> {
  const client = await pool().connect();
  try {
    await client.query('begin');
    if (claims) {
      await client.query("select set_config('request.jwt.claims', $1, true)", [JSON.stringify(claims)]);
    }
    await client.query(`set local role ${role}`);
    const result = await client.query({ text, values: params, rowMode: 'array' });
    await client.query('commit');
    return (result.rows[0] as unknown[] | undefined)?.[0] as T;
  } catch (error) {
    await client.query('rollback').catch(() => undefined);
    throw convert(error);
  } finally {
    client.release();
  }
}

/** Calls api.<fn> the way PostgREST does: one transaction, role `authenticated`, named arguments. */
export async function api<T = any>(actor: Actor | { claims: Record<string, unknown> | null }, fn: string, args: Record<string, unknown> = {}): Promise<T> {
  const names = Object.keys(args);
  const list = names.map((n, i) => `${n} => $${i + 1}`).join(', ');
  return callAs<T>('authenticated', actor.claims, `select api.${fn}(${list})`, names.map((n) => encode(args[n])));
}

/** Calls api.<fn> as the anonymous API role. */
export async function apiAnon<T = any>(fn: string, args: Record<string, unknown> = {}): Promise<T> {
  const names = Object.keys(args);
  const list = names.map((n, i) => `${n} => $${i + 1}`).join(', ');
  return callAs<T>('anon', { role: 'anon' }, `select api.${fn}(${list})`, names.map((n) => encode(args[n])));
}

/** Calls gateway_api.<fn> as the gateway's database role (positional arguments). */
export async function gateway<T = any>(fn: string, args: unknown[] = []): Promise<T> {
  const list = args.map((_, i) => `$${i + 1}`).join(', ');
  return callAs<T>('portal_gateway', null, `select gateway_api.${fn}(${list})`, args.map(encode));
}

/** Calls worker_api.<fn> as the worker's database role (positional arguments). */
export async function worker<T = any>(fn: string, args: unknown[] = []): Promise<T> {
  const list = args.map((_, i) => `$${i + 1}`).join(', ');
  return callAs<T>('portal_worker', null, `select worker_api.${fn}(${list})`, args.map(encode));
}

/** Runs arbitrary SQL under a role, for direct-access denial checks. */
export async function rawAs<T = unknown>(role: string, claims: Record<string, unknown> | null, text: string, params: unknown[] = []): Promise<T> {
  return callAs<T>(role, claims, text, params);
}

export function key(): string {
  return randomBytes(18).toString('base64url');
}

/** Issues a single-use action proof exactly as the gateway does after a fresh step-up. */
export async function proof(actor: Actor, action: string, objectId: string | null, revision: number | null, content: unknown): Promise<string> {
  const token = randomBytes(32).toString('base64url');
  const digest = createHash('sha256').update(token, 'utf8').digest();
  await gateway('proof_issue', [actor.handle, digest, action, objectId, revision, content ?? {}]);
  return token;
}

export async function expectApiError(promise: Promise<unknown>, status: number, code?: string, detail?: string): Promise<ApiError> {
  try {
    await promise;
  } catch (error) {
    if (!(error instanceof ApiError)) throw error;
    if (error.status !== status || (code !== undefined && error.code !== code) || (detail !== undefined && error.detail !== detail)) {
      throw new Error(`expected ${status} ${code ?? ''} ${detail ?? ''} but got ${error.message}`, { cause: error });
    }
    return error;
  }
  throw new Error(`expected ${status} ${code ?? ''} but the call succeeded`);
}

export interface World {
  tag: string;
  domain: string;
  company: string;
  op1: TestUser;
  op2: TestUser;
  tech: TestUser;
  tech2: TestUser;
  requester: TestUser;
  requester2: TestUser;
  approver: TestUser;
  approver2: TestUser;
  admin: TestUser;
  auditor: TestUser;
  products: { bluebeam: string; m365: string; acrobat: string; autodesk: string; vpn: string };
  employees: { maya: string; liam: string; priya: string };
}

export interface WorldOptions {
  ticketMode?: 'on_approval' | 'on_submission';
  timeZone?: string;
  bluebeam?: [number, number | null];
}

/** A complete synthetic client with its own people, catalogue and directory. */
export async function makeWorld(options: WorldOptions = {}): Promise<World> {
  const t = tag();
  const domain = `client-${t}.example`;
  const ict = `ict-${t}.example`;
  const op1 = await newUser('Olivia Operator', ict);
  const op2 = await newUser('Oscar Operator', ict, op1.id);
  await sql('select portal_fixture.operator($1), portal_fixture.operator($2)', [op1.id, op2.id]);
  const prefix = `T${[...t.slice(0, 4)].map((c) => String.fromCharCode(65 + (parseInt(c, 16) % 26))).join('')}`;
  const company = await one<string>('select portal_fixture.company($1, $2, $3)', [
    JSON.stringify({
      name: `Test Client ${t}`,
      domain,
      timeZone: options.timeZone ?? 'Australia/Sydney',
      prefix,
      ticketMode: options.ticketMode ?? 'on_approval',
    }),
    op1.id,
    op2.id,
  ]);
  trackCompany(company);
  const mk = (name: string, d: string) => newUser(name, d, op1.id);
  const [tech, tech2, requester, requester2, approver, approver2, admin, auditor] = await Promise.all([
    mk('Taylor Technician', ict),
    mk('Toby Technician', ict),
    mk('Riley Requester', domain),
    mk('Robin Requester', domain),
    mk('Avery Approver', domain),
    mk('Ashton Approver', domain),
    mk('Alex Admin', domain),
    mk('Audrey Auditor', domain),
  ]);
  const member = (u: TestUser, roles: string[], authorities: string[] | null = null) =>
    sql('select portal_fixture.member($1, $2, $3, $4, $5, $6)', [company, u.id, roles, authorities, op1.id, op2.id]);
  await member(tech, ['technician'], ['stock.reconcile']);
  await member(tech2, ['technician']);
  await member(requester, ['requester']);
  await member(requester2, ['requester']);
  await member(approver, ['approver'], ['approve.purchase']);
  await member(approver2, ['approver'], ['approve.forwarding']);
  await member(admin, ['company_admin']);
  await member(auditor, ['auditor'], ['audit.export']);
  const [assignable, used] = options.bluebeam ?? [100, 92];
  const product = (vendor: string, sku: string, name: string, category: string, model: string, a: number | null = null, u: number | null = null) =>
    one<string>('select portal_fixture.product($1, $2, $3, $4, $5, $6, $7, $8)', [company, vendor, sku, name, category, model, a, u]);
  const products = {
    bluebeam: await product('Bluebeam', 'BB-COMPLETE', 'Bluebeam Complete', 'bluebeam', 'seat', assignable, used),
    m365: await product('Microsoft', 'M365-BP', 'Microsoft 365 Business Premium', 'microsoft365', 'seat', 60, 55),
    acrobat: await product('Adobe', 'ACRO-PRO', 'Adobe Acrobat Pro', 'adobe', 'seat', 10, 10),
    autodesk: await product('Autodesk', 'AEC-COLL', 'Autodesk AEC Collection', 'autodesk', 'seat', 25, null),
    vpn: await product('IC Technology', 'VPN', 'Remote access VPN', 'custom', 'unlimited'),
  };
  const employee = (ref: string, given: string, family: string) =>
    one<string>('select portal_fixture.employee($1, $2, $3, $4, $5, $6, $7)', [
      company, ref, given, family, `${given}.${family}@${domain}`.toLowerCase(), 'Architect', 'Design',
    ]);
  const employees = {
    maya: await employee('E1001', 'Maya', 'Thornton'),
    liam: await employee('E1002', 'Liam', 'Castellano'),
    priya: await employee('E1003', 'Priya', 'Raman'),
  };
  return { tag: t, domain, company, op1, op2, tech, tech2, requester, requester2, approver, approver2, admin, auditor, products, employees };
}

export interface FormRef {
  id: string;
  version: number;
  kind: string;
}

export async function formFor(company: string, kind: string): Promise<FormRef> {
  const rows = await sql<{ id: string; version: number }>(
    'select id, published_version as version from portal.forms where company_id = $1 and kind = $2',
    [company, kind],
  );
  const row = rows[0];
  if (!row) throw new Error(`no ${kind} form`);
  return { id: row.id, version: row.version, kind };
}

/** A local wall-clock time some days ahead in the company's zone, as 'YYYY-MM-DDTHH:MM'. */
export function localInDays(days: number, hour = 9): string {
  const d = new Date(Date.now() + days * 86_400_000);
  const iso = d.toISOString().slice(0, 10);
  return `${iso}T${String(hour).padStart(2, '0')}:00`;
}

export interface StockNumbers {
  used: number | null;
  reserved: number;
  pendingReturn: number;
  available: number | null;
  deficit: number | null;
  assignable: number | null;
  status: string;
}

export async function stockOf(actor: Actor, productId: string): Promise<StockNumbers> {
  const list = await api<{ products: Array<{ id: string; stock: StockNumbers }> }>(actor, 'stock_list', { p_ctx: actor.ctx });
  const found = list.products.find((p) => p.id === productId);
  if (!found) throw new Error('product not in stock list');
  return found.stock;
}

// ---------------------------------------------------------------------------------------
// Gateway (session store) helpers
// ---------------------------------------------------------------------------------------

/** A fresh opaque session handle digest, as the gateway derives one from a new cookie value. */
export function newHandle(): Buffer {
  return randomBytes(32);
}

export function sha256(text: string): Buffer {
  return createHash('sha256').update(text, 'utf8').digest();
}

/** Calls a table-returning gateway_api function and gives back its first row (or null). */
export async function gatewayRow<T = any>(fn: string, args: unknown[] = []): Promise<T | null> {
  const list = args.map((_, i) => `$${i + 1}`).join(', ');
  const row = await callAs<T | undefined>('portal_gateway', null, `select row_to_json(t) from gateway_api.${fn}(${list}) t`, args.map(encode));
  return row ?? null;
}

/** A person who exists at the identity provider only: no portal profile, no binding. */
export async function providerUser(name: string, domain: string, exactEmail: string | null = null): Promise<{ id: string; email: string }> {
  const id = randomUUID();
  const email = exactEmail ?? `${name.toLowerCase().replace(/[^a-z]+/g, '.')}.${tag()}@${domain}`;
  await sql(
    `insert into auth.users (instance_id, id, aud, role, email, email_confirmed_at, created_at, updated_at,
       raw_app_meta_data, raw_user_meta_data)
     values ('00000000-0000-0000-0000-000000000000', $1, 'authenticated', 'authenticated', $2, now(), now(), now(),
       '{"provider":"email","providers":["email"]}', '{}')`,
    [id, email],
  );
  return { id, email };
}

/** A provider-side authenticator (TOTP) factor row for the user. */
export async function providerFactor(userId: string, status: 'verified' | 'unverified' = 'verified', factorId: string = randomUUID()): Promise<string> {
  await sql(
    `insert into auth.mfa_factors (id, user_id, friendly_name, factor_type, status, created_at, updated_at, secret)
     values ($1, $2, $3, 'totp', $4::auth.factor_status, now(), now(), 'SYNTHETICSECRETNOTREAL')`,
    [factorId, userId, `Authenticator ${tag()}`, status],
  );
  return factorId;
}

/** A provider session row, as the identity provider holds after the email code (aal1) or the authenticator (aal2). */
export async function providerSession(userId: string, aal: 'aal1' | 'aal2' = 'aal1', factorId: string | null = null): Promise<string> {
  const id = randomUUID();
  await sql(
    `insert into auth.sessions (id, user_id, created_at, updated_at, aal, factor_id)
     values ($1, $2, now(), now(), $3::auth.aal_level, $4)`,
    [id, userId, aal, factorId],
  );
  return id;
}

export async function providerSessionSet(sessionId: string, aal: 'aal1' | 'aal2', factorId: string | null): Promise<void> {
  await sql('update auth.sessions set aal = $2::auth.aal_level, factor_id = $3, updated_at = now() where id = $1', [sessionId, aal, factorId]);
}

const TOKEN_BLOB = Buffer.from('synthetic-encrypted-provider-tokens');

export function accessExpiry(minutes = 55): string {
  return new Date(Date.now() + minutes * 60_000).toISOString();
}

export interface Challenge {
  handle: Buffer;
  begin: { session_id: string; send: boolean };
}

/** Step one of sign-in exactly as the gateway performs it: an email code challenge. */
export async function challenge(email: string, handle: Buffer = newHandle()): Promise<Challenge> {
  const begin = await gateway<{ session_id: string; send: boolean }>('challenge_begin', [handle, email, 'Chrome on Linux', randomBytes(32)]);
  return { handle, begin };
}

export interface Preauth {
  handle: Buffer;
  providerSessionId: string;
  result: { next: string; session_id?: string };
}

/** Step two: the email code was correct; the provider issued an aal1 session. */
export async function promote(user: { id: string; email: string }, from: Buffer): Promise<Preauth> {
  const providerSessionId = await providerSession(user.id, 'aal1', null);
  const handle = newHandle();
  const result = await gateway<{ next: string; session_id?: string }>('session_promote', [
    from, handle, user.id, providerSessionId, TOKEN_BLOB, 'v1', accessExpiry(), randomUUID(),
  ]);
  return { handle, providerSessionId, result };
}

/** Step three: the authenticator code was correct; the provider session is now aal2 for that factor. */
export async function activate(pre: Preauth, factorId: string): Promise<{ handle: Buffer; result: { company_id: string | null; context_version: number; session_id: string } }> {
  await providerSessionSet(pre.providerSessionId, 'aal2', factorId);
  const handle = newHandle();
  const result = await gateway<{ company_id: string | null; context_version: number; session_id: string }>('session_activate', [
    pre.handle, handle, TOKEN_BLOB, 'v1', accessExpiry(), randomUUID(),
  ]);
  return { handle, result };
}

/** The whole sign-in through the real gateway functions (no fixture shortcut). */
export async function gatewaySignIn(user: TestUser): Promise<Actor> {
  const c = await challenge(user.email);
  const pre = await promote(user, c.handle);
  const act = await activate(pre, user.factorId);
  const companyId = act.result.company_id;
  return {
    user,
    sid: pre.providerSessionId,
    handle: act.handle,
    companyId,
    ctx: { companyId, contextVersion: act.result.context_version },
    claims: { sub: user.id, session_id: pre.providerSessionId, aal: 'aal2', role: 'authenticated', email: user.email },
  };
}

/** Switches the active company context through the gateway; the handle rotates. */
export async function selectContext(actor: Actor, companyId: string, kind: 'member' | 'control' | 'support' = 'member'): Promise<Actor> {
  const handle = newHandle();
  const result = await gateway<{ company_id: string; context_kind: string; context_version: number }>('context_select', [
    actor.handle, handle, companyId, kind, randomUUID(),
  ]);
  return { ...actor, handle, companyId: result.company_id, ctx: { companyId: result.company_id, contextVersion: result.context_version } };
}

// ---------------------------------------------------------------------------------------
// Worker helpers
// ---------------------------------------------------------------------------------------

/**
 * Calls worker_api.<fn> as the worker role, with every queue row that belongs to a company
 * outside `companies` hidden for the duration of that one transaction. The worker functions
 * are platform-wide by design; this keeps a test from claiming, reaping or reconciling
 * deliveries that belong to other work on the shared local database, and makes the result
 * deterministic. The function under test runs unmodified, and no other session ever sees
 * the hidden rows change.
 */
export async function workerScoped<T = any>(companies: string[], fn: string, args: unknown[] = [], onlyEvents: string[] | null = null): Promise<T> {
  const client = await pool().connect();
  try {
    await client.query('begin');
    // With `onlyEvents`, every other queue row is hidden too, so one named delivery can be
    // picked up deterministically. Hiding never changes a row's state, so the per-stream
    // ordering rule of the claim still sees earlier unresolved deliveries.
    const hidden = await client.query<{ id: string; state: string; available_at: string; lease_until: string | null }>(
      `select e.id, e.state, e.available_at::text as available_at, e.lease_until::text as lease_until
         from portal.outbox_events e
        where (e.company_id <> all($1::uuid[]) or ($2::uuid[] is not null and e.id <> all($2::uuid[])))
          and e.state in ('pending', 'unknown', 'claimed')
        order by e.id
          for update of e skip locked`,
      [companies, onlyEvents],
    );
    const ids = hidden.rows.map((r) => r.id);
    if (ids.length > 0) {
      await client.query(
        `update portal.outbox_events e
            set available_at = case when e.state = 'claimed' then e.available_at else 'infinity'::timestamptz end,
                lease_until = case when e.state = 'claimed' then 'infinity'::timestamptz else e.lease_until end
          where e.id = any($1::uuid[])`,
        [ids],
      );
    }
    await client.query('set local role portal_worker');
    const list = args.map((_, i) => `$${i + 1}`).join(', ');
    const result = await client.query({ text: `select worker_api.${fn}(${list})`, values: args.map(encode), rowMode: 'array' });
    await client.query('reset role');
    if (ids.length > 0) {
      await client.query(
        `update portal.outbox_events e
            set available_at = h.available_at::timestamptz, lease_until = h.lease_until::timestamptz
           from unnest($1::uuid[], $2::text[], $3::text[]) as h(id, available_at, lease_until)
          where e.id = h.id`,
        [ids, hidden.rows.map((r) => r.available_at), hidden.rows.map((r) => r.lease_until)],
      );
    }
    await client.query('commit');
    return (result.rows[0] as unknown[] | undefined)?.[0] as T;
  } catch (error) {
    await client.query('rollback').catch(() => undefined);
    throw convert(error);
  } finally {
    client.release();
  }
}

/**
 * Calls worker_api.sweep(scope) as the worker role, confined to `companies`. The sweep walks
 * every live company on the platform; on the shared local database that would raise alerts,
 * queue reminders and write purge records for companies that belong to other work. Inside
 * one transaction every other live company is marked as exited (and its due urgent alerts as
 * already escalated) just before the call and put back exactly as it was just after, with
 * row triggers off for those two bookkeeping statements only, so that neither the version
 * counters of those companies nor anything another session can see is changed.
 */
export async function sweepScoped<T = any>(companies: string[], scope: string): Promise<T> {
  const client = await pool().connect();
  const bookkeeping = async (statements: () => Promise<void>) => {
    await client.query('set local session_replication_role = replica');
    await statements();
    await client.query('set local session_replication_role = origin');
  };
  try {
    await client.query('begin');
    const foreign = await client.query<{ id: string; state: string }>(
      `select c.id, c.state from portal.companies c
        where c.id <> all($1::uuid[]) and c.state <> 'exited'
        order by c.id
          for no key update skip locked`,
      [companies],
    );
    const alerts = await client.query<{ id: string }>(
      `select a.id from portal.alerts a
        where a.company_id <> all($1::uuid[]) and a.kind = 'urgent_unacknowledged' and a.state = 'open' and a.escalated_at is null
        order by a.id
          for update skip locked`,
      [companies],
    );
    const companyIds = foreign.rows.map((r) => r.id);
    const alertIds = alerts.rows.map((r) => r.id);
    await bookkeeping(async () => {
      if (companyIds.length > 0) await client.query("update portal.companies set state = 'exited' where id = any($1::uuid[])", [companyIds]);
      if (alertIds.length > 0) await client.query("update portal.alerts set escalated_at = 'infinity' where id = any($1::uuid[])", [alertIds]);
    });
    await client.query('set local role portal_worker');
    const result = await client.query({ text: 'select worker_api.sweep($1)', values: [scope], rowMode: 'array' });
    await client.query('reset role');
    await bookkeeping(async () => {
      if (companyIds.length > 0) {
        await client.query(
          `update portal.companies c set state = h.state
             from unnest($1::uuid[], $2::text[]) as h(id, state)
            where c.id = h.id`,
          [companyIds, foreign.rows.map((r) => r.state)],
        );
      }
      if (alertIds.length > 0) await client.query('update portal.alerts set escalated_at = null where id = any($1::uuid[])', [alertIds]);
    });
    await client.query('commit');
    return (result.rows[0] as unknown[] | undefined)?.[0] as T;
  } catch (error) {
    await client.query('rollback').catch(() => undefined);
    throw convert(error);
  } finally {
    client.release();
  }
}

// ---------------------------------------------------------------------------------------
// Concurrency helper
// ---------------------------------------------------------------------------------------

export interface ApiCall {
  actor: Actor;
  fn: string;
  args: Record<string, unknown>;
}

export interface Settled<T = any> {
  ok: boolean;
  value?: T;
  error?: ApiError;
}

const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function beginAs(client: pg.PoolClient, actor: Actor): Promise<void> {
  await client.query('begin');
  await client.query("select set_config('request.jwt.claims', $1, true)", [JSON.stringify(actor.claims)]);
  await client.query('set local role authenticated');
}

async function runCall(client: pg.PoolClient, call: ApiCall): Promise<Settled> {
  const names = Object.keys(call.args);
  const list = names.map((n, i) => `${n} => $${i + 1}`).join(', ');
  try {
    const result = await client.query({ text: `select api.${call.fn}(${list})`, values: names.map((n) => encode(call.args[n])), rowMode: 'array' });
    return { ok: true, value: (result.rows[0] as unknown[] | undefined)?.[0] };
  } catch (error) {
    const converted = convert(error);
    if (converted instanceof ApiError) return { ok: false, error: converted };
    throw converted;
  }
}

/**
 * Two api.* calls on two connections that genuinely overlap: the first call runs and its
 * transaction is held open; the second is started and, when it needs something the first
 * holds, is observed waiting on a lock before the first is finished (committed when it
 * succeeded and `firstCommits` is true, otherwise rolled back, as when the connection dies
 * before commit). `blocked` reports whether the second call really had to wait.
 */
export async function overlap(first: ApiCall, second: ApiCall, firstCommits = true): Promise<{ first: Settled; second: Settled; blocked: boolean }> {
  const c1 = await pool().connect();
  const c2 = await pool().connect();
  try {
    await beginAs(c1, first.actor);
    await beginAs(c2, second.actor);
    const pid = (await c2.query<{ pid: number }>('select pg_backend_pid() as pid')).rows[0]?.pid;
    const r1 = await runCall(c1, first);
    let settled = false;
    const pending = runCall(c2, second).then((r) => {
      settled = true;
      return r;
    });
    let blocked = false;
    for (let i = 0; i < 300 && !settled; i += 1) {
      const waiting = await pool().query<{ wait_event_type: string | null }>('select wait_event_type from pg_stat_activity where pid = $1', [pid]);
      if (waiting.rows[0]?.wait_event_type === 'Lock') {
        blocked = true;
        break;
      }
      await pause(10);
    }
    await c1.query(r1.ok && firstCommits ? 'commit' : 'rollback');
    const r2 = await pending;
    await c2.query(r2.ok ? 'commit' : 'rollback');
    return { first: r1, second: r2, blocked };
  } catch (error) {
    await c1.query('rollback').catch(() => undefined);
    await c2.query('rollback').catch(() => undefined);
    throw error;
  } finally {
    c1.release();
    c2.release();
  }
}

/** Runs one api.* call and then abandons the transaction, as when the connection is lost before commit. */
export async function apiThenRollback(call: ApiCall): Promise<Settled> {
  const client = await pool().connect();
  try {
    await beginAs(client, call.actor);
    const result = await runCall(client, call);
    await client.query('rollback');
    return result;
  } finally {
    client.release();
  }
}

// ---------------------------------------------------------------------------------------
// Catalogue of entry points, for sweeps that must hold for every function
// ---------------------------------------------------------------------------------------

export interface FnInfo {
  schema: string;
  name: string;
  args: string[];
  types: string[];
  returns: string;
}

/** Every function in a schema with its input argument names and types. */
export async function listFunctions(schema: string): Promise<FnInfo[]> {
  return sql<FnInfo>(
    `select n.nspname as schema, p.proname as name,
            coalesce(p.proargnames[1:p.pronargs], '{}'::text[]) as args,
            array(select format_type(t, null) from unnest(p.proargtypes::oid[]) t) as types,
            format_type(p.prorettype, null) as returns
       from pg_proc p join pg_namespace n on n.oid = p.pronamespace
      where n.nspname = $1
      order by p.proname`,
    [schema],
  );
}

function placeholder(type: string): unknown {
  switch (type) {
    case 'jsonb':
      return '{}';
    case 'uuid':
      return randomUUID();
    case 'integer':
    case 'bigint':
      return '1';
    case 'boolean':
      return 'false';
    case 'bytea':
      return randomBytes(32);
    case 'timestamp with time zone':
      return new Date().toISOString();
    case 'text[]':
      return '{}';
    default:
      return 'x'.repeat(24);
  }
}

/** A syntactically valid call of the function with harmless placeholder arguments. */
export function placeholderCall(f: FnInfo, overrides: Record<string, unknown> = {}): { text: string; params: unknown[] } {
  const list = f.args.map((a, i) => `${a} => $${i + 1}::${f.types[i]}`).join(', ');
  const params = f.args.map((a, i) => (a in overrides ? encode(overrides[a]) : placeholder(f.types[i] ?? 'text')));
  return { text: `select ${f.schema}.${f.name}(${list})`, params };
}

export interface SweepOutcome {
  fn: string;
  status: number | null;
  code: string | null;
  value?: unknown;
}

/** Calls every listed function under a role and claims, and reports how each one answered. */
export async function sweep(
  role: string,
  claims: Record<string, unknown> | null,
  functions: FnInfo[],
  overrides: Record<string, unknown> = {},
): Promise<SweepOutcome[]> {
  const out: SweepOutcome[] = [];
  const queue = [...functions];
  const runners = Array.from({ length: 6 }, async () => {
    for (;;) {
      const f = queue.shift();
      if (!f) return;
      const call = placeholderCall(f, overrides);
      try {
        const value = await callAs<unknown>(role, claims, call.text, call.params);
        out.push({ fn: f.name, status: null, code: null, value });
      } catch (error) {
        if (!(error instanceof ApiError)) throw new Error(`${f.schema}.${f.name}: ${String(error)}`, { cause: error });
        out.push({ fn: f.name, status: error.status, code: error.code });
      }
    }
  });
  await Promise.all(runners);
  return out.sort((a, b) => a.fn.localeCompare(b.fn));
}
