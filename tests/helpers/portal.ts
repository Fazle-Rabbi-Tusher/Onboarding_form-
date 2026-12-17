// Integration helpers: a browser-like client that drives the real API handler against the
// local database and mail catcher, and direct database access for setting up companies.
import { randomBytes } from 'node:crypto';
import pg from 'pg';
import { handle } from '../../netlify/gateway/app.ts';
import { LOCAL_ADMIN_DB, LOCAL_MAIL, LOCAL_ORIGIN, loadLocalEnv } from '../../scripts/lib/local.ts';
import { latestCode } from '../../scripts/lib/mail.ts';

export const MAIL = LOCAL_MAIL;

let pool: pg.Pool | undefined;

/** Superuser access to the local database, for test setup only. */
export async function sql<T extends pg.QueryResultRow = pg.QueryResultRow>(text: string, params: unknown[] = []): Promise<T[]> {
  pool ??= new pg.Pool({ connectionString: LOCAL_ADMIN_DB, max: 2 });
  return (await pool.query<T>(text, params)).rows;
}

export async function closeDb(): Promise<void> {
  await pool?.end();
  pool = undefined;
}

export const tag = (): string => randomBytes(4).toString('hex');

export interface TestCompany {
  id: string;
  name: string;
  domain: string;
  licences: Record<string, string>;
}

/** A fresh company with its own domain and licences, so tests never share counts. */
export async function testCompany(licences: Array<{ name: string; total: number; used: number }>): Promise<TestCompany> {
  const t = tag();
  const [company] = await sql<{ id: string }>('insert into portal.companies (name) values ($1) returning id', [`Test Co ${t}`]);
  const id = company?.id as string;
  const domain = `t${t}.example`;
  await sql('insert into portal.company_domains (domain, company_id) values ($1, $2)', [domain, id]);
  const ids: Record<string, string> = {};
  for (const licence of licences) {
    const [row] = await sql<{ id: string }>('insert into portal.licences (company_id, name, total, used) values ($1, $2, $3, $4) returning id', [id, licence.name, licence.total, licence.used]);
    ids[licence.name] = row?.id as string;
  }
  return { id, name: `Test Co ${t}`, domain, licences: ids };
}

export async function seats(licenceId: string): Promise<{ total: number; used: number }> {
  const [row] = await sql<{ total: number; used: number }>('select total, used from portal.licences where id = $1', [licenceId]);
  return row as { total: number; used: number };
}

export interface Reply<T = any> {
  status: number;
  body: T;
}

/** One browser profile: its cookie and its in-memory request-forgery token. */
export class Client {
  cookie: string | null = null;
  csrf: string | null = null;
  /** The address this browser signed in with (lower case). */
  email = '';
  readonly env = loadLocalEnv() as NodeJS.ProcessEnv;
  /** Each simulated browser arrives from its own documentation-range address. */
  readonly ip = `2001:db8::${randomBytes(2).toString('hex')}:${randomBytes(2).toString('hex')}`;

  async call<T = any>(method: 'GET' | 'POST', path: string, body?: unknown, options: { csrf?: string | null; origin?: string } = {}): Promise<Reply<T>> {
    const headers = new Headers({ 'Sec-Fetch-Site': 'same-origin' });
    if (this.cookie) headers.set('Cookie', `__Host-portal=${this.cookie}`);
    if (method === 'POST') {
      headers.set('Origin', options.origin ?? LOCAL_ORIGIN);
      headers.set('Content-Type', 'application/json');
      const csrf = options.csrf === undefined ? this.csrf : options.csrf;
      if (csrf) headers.set('X-CSRF-Token', csrf);
    }
    const response = await handle(
      new Request(`${LOCAL_ORIGIN}/api${path}`, { method, headers, body: method === 'POST' ? JSON.stringify(body ?? {}) : undefined }),
      { clientIp: this.ip }, this.env,
    );
    for (const setCookie of response.headers.getSetCookie()) {
      const match = /^__Host-portal=([^;]*)/.exec(setCookie);
      if (match) this.cookie = match[1] ? match[1] : null;
    }
    return { status: response.status, body: (await response.json()) as T };
  }

  /** The raw response, for routes that do not answer with JSON. */
  async raw(method: 'GET' | 'POST', path: string): Promise<Response> {
    const headers = new Headers({ 'Sec-Fetch-Site': 'same-origin' });
    if (this.cookie) headers.set('Cookie', `__Host-portal=${this.cookie}`);
    return handle(new Request(`${LOCAL_ORIGIN}/api${path}`, { method, headers }), { clientIp: this.ip }, this.env);
  }

  get = <T = any>(path: string): Promise<Reply<T>> => this.call<T>('GET', path);
  post = <T = any>(path: string, body?: unknown): Promise<Reply<T>> => this.call<T>('POST', path, body);

  /** Signs in the way a person does: ask for a code, read it from the mail catcher, enter it. */
  async signIn(email: string): Promise<Reply> {
    const since = Date.now();
    const asked = await this.post('/auth/code', { email });
    if (asked.status !== 200) throw new Error(`Asking for a code failed: ${asked.status} ${JSON.stringify(asked.body)}`);
    const code = await latestCode(MAIL, email, since);
    const verified = await this.post('/auth/verify', { email, code });
    if (verified.status !== 200) throw new Error(`Verifying failed: ${verified.status} ${JSON.stringify(verified.body)}`);
    this.csrf = verified.body.csrf;
    this.email = email.toLowerCase();
    return verified;
  }

  static async signedIn(email: string): Promise<Client> {
    const client = new Client();
    await client.signIn(email);
    return client;
  }
}
