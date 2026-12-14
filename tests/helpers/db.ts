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

export async function closePool(): Promise<void> {
  if (poolRef) {
    await poolRef.end();
    poolRef = undefined;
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
      throw new Error(`expected ${status} ${code ?? ''} ${detail ?? ''} but got ${error.message}`);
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
