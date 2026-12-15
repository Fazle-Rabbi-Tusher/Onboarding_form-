// npm run test:load [-- --sessions 20 --seconds 20 --p95 1500 --target https://localhost:8443]
//
// Acceptance check A21, on this machine only: N people signed in at once, each reading the
// dashboard, their request list and the licence position for a fixed time. Reports latency
// percentiles and errors by status, and fails on any server error or a p95 over budget.
//
// It starts nothing. Run `npm run local:start`, `npm run db:reset:local` and `npm run dev`
// (or `npm run gateway`) first. It seeds a fresh synthetic company and people through the
// same helpers the integration suite uses, and signs each person in over HTTPS with the
// emailed code from the local mail catcher and their authenticator.
import { Agent, request as httpsRequest } from 'node:https';
import { performance } from 'node:perf_hooks';
import { parseArgs } from 'node:util';
import { closePool, sql } from '../tests/helpers/db.ts';
import { localStack, makeRealWorld, realUser, type RealUser } from '../tests/helpers/portal.ts';
import { LOCAL_ORIGIN } from './lib/local.ts';
import { awaitSendWindow, latestCode } from './lib/mail.ts';
import { nextTotp } from './lib/totp.ts';

const LOOPBACK = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);
/** The gateway refuses more sign-in codes than this from one address in ten minutes. */
const CODE_LIMIT_PER_ADDRESS = 30;

function options(): { target: URL; sessions: number; seconds: number; p95: number } {
  const { values } = parseArgs({
    options: {
      sessions: { type: 'string', default: '20' },
      seconds: { type: 'string', default: '20' },
      p95: { type: 'string', default: '1500' },
      target: { type: 'string', default: LOCAL_ORIGIN },
    },
    strict: true,
  });
  const whole = (name: string, raw: string, min: number, max: number): number => {
    const n = Number(raw);
    if (!Number.isInteger(n) || n < min || n > max) throw new Error(`--${name} must be a whole number from ${min} to ${max}.`);
    return n;
  };
  let target: URL;
  try {
    target = new URL(values.target);
  } catch {
    throw new Error('--target is not a valid URL.');
  }
  if (target.protocol !== 'https:' || !LOOPBACK.has(target.hostname)) {
    // The relaxed certificate check below is only acceptable for this machine's own server.
    throw new Error('--target must be an https URL on this machine (localhost or 127.0.0.1). The load check never runs against a deployed portal.');
  }
  return {
    target,
    sessions: whole('sessions', values.sessions, 1, CODE_LIMIT_PER_ADDRESS - 2),
    seconds: whole('seconds', values.seconds, 1, 600),
    p95: whole('p95', values.p95, 1, 60_000),
  };
}

const opts = (() => {
  try {
    return options();
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
})();

// The local server uses a self-signed certificate. Certificate checks are relaxed for this one
// agent, which is only ever pointed at a loopback address (checked above). Nothing else in the
// process is affected.
const loopbackAgent = new Agent({ keepAlive: true, maxSockets: opts.sessions + 4, rejectUnauthorized: false });

interface Reply {
  status: number;
  body: any;
  setCookie: string[];
}

function call(method: 'GET' | 'POST', path: string, headers: Record<string, string>, body?: unknown): Promise<Reply> {
  const url = new URL(`/api${path}`, opts.target);
  const payload = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
  return new Promise((resolve, reject) => {
    const req = httpsRequest(url, {
      method,
      agent: loopbackAgent,
      timeout: 30_000,
      headers: {
        Accept: 'application/json',
        'Sec-Fetch-Site': 'same-origin',
        'User-Agent': 'portal-load-check',
        ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': String(payload.byteLength) } : {}),
        ...headers,
      },
    }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let parsed: unknown;
        try {
          parsed = text ? JSON.parse(text) : null;
        } catch {
          parsed = null;
        }
        const raw = res.headers['set-cookie'];
        resolve({ status: res.statusCode ?? 0, body: parsed, setCookie: Array.isArray(raw) ? raw : [] });
      });
      res.on('error', reject);
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

/** One simulated browser: a cookie jar of one, the CSRF token and the company context. */
class Browser {
  cookie: string | null = null;
  csrf: string | null = null;
  company: string | null = null;
  contextVersion: string | null = null;

  private headers(method: 'GET' | 'POST'): Record<string, string> {
    const h: Record<string, string> = {};
    if (this.cookie) h.Cookie = `__Host-portal=${this.cookie}`;
    if (method === 'POST') {
      // The gateway accepts state changes only from the portal's own origin.
      h.Origin = LOCAL_ORIGIN;
      if (this.csrf) h['X-CSRF-Token'] = this.csrf;
    }
    if (this.company) h['X-Portal-Company'] = this.company;
    if (this.contextVersion) h['X-Portal-Context'] = this.contextVersion;
    return h;
  }

  async send(method: 'GET' | 'POST', path: string, body?: unknown): Promise<Reply> {
    const reply = await call(method, path, this.headers(method), method === 'POST' ? (body ?? {}) : undefined);
    for (const line of reply.setCookie) {
      const match = /^__Host-portal=([^;]*)/.exec(line);
      if (match) this.cookie = match[1] ? match[1] : null;
    }
    if (reply.body && typeof reply.body.csrf === 'string') this.csrf = reply.body.csrf;
    return reply;
  }

  async signIn(user: RealUser, mailUrl: string): Promise<void> {
    const since = await awaitSendWindow(user.email);
    const asked = await this.send('POST', '/auth/code', { email: user.email });
    if (asked.status === 429) throw new Error('sign-in codes are throttled for this address; wait ten minutes or use fewer sessions');
    if (asked.status !== 200) throw new Error(`code request failed with ${asked.status}`);
    const code = await latestCode(mailUrl, user.email, since);
    const verified = await this.send('POST', '/auth/verify', { code });
    if (verified.status !== 200 || verified.body?.next !== 'challenge') throw new Error(`email code step failed with ${verified.status}`);
    const done = await this.send('POST', '/auth/factor/verify', { code: await nextTotp(user.secret) });
    if (done.status !== 200 || done.body?.next !== 'active') throw new Error(`authenticator step failed with ${done.status}`);
    const me = await this.send('GET', '/me');
    if (me.status !== 200) throw new Error(`/me failed with ${me.status}`);
    this.company = me.body?.context?.companyId ?? null;
    this.contextVersion = me.body?.contextVersion === undefined || me.body?.contextVersion === null ? null : String(me.body.contextVersion);
  }
}

async function reachable(): Promise<boolean> {
  try {
    const reply = await call('GET', '/session', {});
    return reply.status > 0;
  } catch {
    return false;
  }
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const rank = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[rank] as number;
}

async function inBatches<T>(items: T[], size: number, work: (item: T, index: number) => Promise<void>): Promise<void> {
  for (let i = 0; i < items.length; i += size) {
    await Promise.all(items.slice(i, i + size).map((item, j) => work(item, i + j)));
  }
}

const READS = ['/dashboard', '/requests', '/stock'] as const;

async function main(): Promise<number> {
  if (!(await reachable())) {
    console.error(`The portal is not reachable at ${opts.target.origin}.`);
    console.error('This check starts nothing itself. Start the local stack and the portal first:');
    console.error('  npm run local:start && npm run db:reset:local && npm run dev');
    return 1;
  }

  console.log(`Seeding a synthetic company with ${opts.sessions} requesters...`);
  const { status } = await localStack();
  const world = await makeRealWorld();
  const people: RealUser[] = [];
  for (let i = 0; i < opts.sessions; i += 1) {
    const letters = String.fromCharCode(65 + (i % 26)) + String.fromCharCode(65 + Math.floor(i / 26));
    const person = await realUser(`Load Tester ${letters}`, world.domain, { reviewer: world.op1.id });
    await sql('select portal_fixture.member($1, $2, $3, $4, $5, $6)', [world.company, person.id, ['requester'], null, world.op1.id, world.op2.id]);
    people.push(person);
  }

  console.log(`Signing in ${opts.sessions} sessions over HTTPS...`);
  const browsers = people.map(() => new Browser());
  const signInFailures: string[] = [];
  await inBatches(people, 5, async (person, index) => {
    try {
      await (browsers[index] as Browser).signIn(person, status.mailUrl);
    } catch (error) {
      signInFailures.push(error instanceof Error ? error.message : 'unknown');
    }
  });
  if (signInFailures.length > 0) {
    console.error(`${signInFailures.length} of ${opts.sessions} sign-ins failed: ${[...new Set(signInFailures)].join('; ')}`);
    return 1;
  }

  console.log(`Running ${opts.sessions} sessions for ${opts.seconds} s (dashboard, request list, licence position)...`);
  const latencies: number[] = [];
  const byStatus = new Map<string, number>();
  const byRoute = new Map<string, number[]>();
  const deadline = Date.now() + opts.seconds * 1000;
  await Promise.all(browsers.map(async (browser) => {
    while (Date.now() < deadline) {
      for (const path of READS) {
        const started = performance.now();
        let label: string;
        try {
          label = String((await browser.send('GET', path)).status);
        } catch (error) {
          label = `network:${error instanceof Error ? error.message : 'error'}`;
        }
        const ms = performance.now() - started;
        latencies.push(ms);
        const bucket = byRoute.get(path) ?? [];
        bucket.push(ms);
        byRoute.set(path, bucket);
        byStatus.set(label, (byStatus.get(label) ?? 0) + 1);
      }
    }
  }));

  latencies.sort((a, b) => a - b);
  const p50 = percentile(latencies, 50);
  const p95 = percentile(latencies, 95);
  const p99 = percentile(latencies, 99);
  const fmt = (n: number): string => `${n.toFixed(0)} ms`;
  console.log(`\nRequests: ${latencies.length} in ${opts.seconds} s (${(latencies.length / opts.seconds).toFixed(1)}/s)`);
  console.log(`Latency: p50 ${fmt(p50)}, p95 ${fmt(p95)}, p99 ${fmt(p99)}, max ${fmt(latencies.at(-1) ?? 0)}`);
  for (const [path, values] of byRoute) {
    const sorted = [...values].sort((a, b) => a - b);
    console.log(`  ${path.padEnd(12)} n=${sorted.length}  p50 ${fmt(percentile(sorted, 50))}  p95 ${fmt(percentile(sorted, 95))}`);
  }
  console.log('Responses by status:');
  for (const [label, n] of [...byStatus].sort()) console.log(`  ${label}: ${n}`);

  const serverErrors = [...byStatus].filter(([label]) => /^5\d\d$/.test(label) || label.startsWith('network')).reduce((n, [, c]) => n + c, 0);
  const otherErrors = [...byStatus].filter(([label]) => /^4\d\d$/.test(label)).reduce((n, [, c]) => n + c, 0);
  const problems: string[] = [];
  if (serverErrors > 0) problems.push(`${serverErrors} server or network error(s)`);
  if (p95 > opts.p95) problems.push(`p95 ${fmt(p95)} is over the ${opts.p95} ms budget`);
  if (otherErrors > 0) console.log(`Note: ${otherErrors} client error response(s); check the session and context headers.`);
  if (problems.length > 0) {
    console.error(`\nA21 load check FAILED: ${problems.join('; ')}.`);
    return 1;
  }
  console.log(`\nA21 load check passed (p95 ${fmt(p95)} within ${opts.p95} ms, no server errors).`);
  return 0;
}

let code = 1;
try {
  code = await main();
} catch (error) {
  console.error(`Load check stopped: ${error instanceof Error ? error.message : String(error)}`);
} finally {
  loopbackAgent.destroy();
  await closePool().catch(() => undefined);
}
process.exit(code);
