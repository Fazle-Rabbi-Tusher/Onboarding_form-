// The worker core against the real local stack: the restricted `portal_worker` login, the
// stand-in helpdesk inside the local database and the local mail catcher (Mailpit).
//
// `claim`, `reap` and `reconcile_list` walk the whole platform queue. On the shared local
// database they are routed through `workerScoped`, which runs the unmodified function as
// `portal_worker` while hiding other companies' queue rows, so this suite only ever delivers
// its own synthetic company's work. Every other worker_api call goes over the worker's own
// connection. The capability report and the platform-wide minute sweep are not run here.
import { createHash } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { LOCAL_MAIL, loadLocalEnv } from '../../scripts/lib/local.ts';
import { mailFor } from '../../scripts/lib/mail.ts';
import { createLocalWorker, type LocalWorker } from '../../scripts/worker-local.ts';
import { type MockFault, type MockFaultPlan } from '../../supabase/functions/_shared/worker/helpdesk/mock.ts';
import { runTask, type RunSummary } from '../../supabase/functions/_shared/worker/run.ts';
import { type WorkerDeps } from '../../supabase/functions/_shared/worker/runtime.ts';
import { type Db } from '../../supabase/functions/_shared/worker/types.ts';
import { api, closePool, key, makeWorld, one, providerUser, signIn, sql, tag, workerScoped, type Actor, type World } from '../helpers/db.ts';
import { decide, onboardAnswers, outbox, submit } from '../helpers/flows.ts';

const PLATFORM_WIDE = new Set(['claim', 'reap', 'reconcile_list']);

let w: World;
let requester: Actor;
let approver: Actor;
let admin: Actor;
let local: LocalWorker;
let deps: WorkerDeps;
let publicUrl = '';
const logLines: string[] = [];
const faults = new Map<string, MockFault[]>();

/** Faults are scripted per portal reference by the test that needs them. */
const faultPlan: MockFaultPlan = { take: (reference) => faults.get(reference)?.shift() ?? null };

function scoped(company: string, direct: Db): Db {
  return {
    call<T>(fn: string, args: unknown[]): Promise<T> {
      return PLATFORM_WIDE.has(fn) ? workerScoped<T>([company], fn, args) : direct.call<T>(fn, args);
    },
  };
}

async function tick(): Promise<RunSummary> {
  // Skip the platform-wide capability report and minute sweep (see the header).
  deps.state.capabilitiesReportedAt = Date.now();
  deps.state.minuteSweepAt = Date.now();
  return runTask(deps, 'tick');
}

async function eventState(id: string): Promise<string> {
  return one<string>('select state from portal.outbox_events where id = $1', [id]);
}

/** Ticks until the event has left the queue (or the limit is reached). */
async function settle(eventId: string, maxTicks = 8): Promise<string> {
  let state = await eventState(eventId);
  for (let i = 0; i < maxTicks && (state === 'pending' || state === 'claimed'); i += 1) {
    await tick();
    state = await eventState(eventId);
  }
  return state;
}

async function link(requestId: string): Promise<{ state: string; external_ref: string | null }> {
  const rows = await sql<{ state: string; external_ref: string | null }>(
    'select state, external_ref from portal.ticket_links where company_id = $1 and request_id = $2', [w.company, requestId]);
  return rows[0] ?? { state: 'missing', external_ref: null };
}

async function mockTickets(reference: string): Promise<string[]> {
  const rows = await sql<{ external_ref: string }>(
    'select external_ref from portal.mock_tickets where company_id = $1 and reference = $2 order by created_at', [w.company, reference]);
  return rows.map((r) => r.external_ref);
}

async function approvedRequest(): Promise<{ id: string; reference: string; eventId: string }> {
  const submitted = await submit(requester, w, 'onboard', onboardAnswers(w.products.bluebeam));
  await decide(approver, submitted.id, 'approve', submitted.revision);
  const creates = await outbox(w.company, 'ticket.create', submitted.id);
  expect(creates).toHaveLength(1);
  return { id: submitted.id, reference: submitted.reference, eventId: creates[0]!.id };
}

beforeAll(async () => {
  w = await makeWorld();
  [requester, approver, admin] = await Promise.all([
    signIn(w.requester, w.company), signIn(w.approver, w.company), signIn(w.admin, w.company),
  ]);
  const env = loadLocalEnv();
  // The worker's own login and the local defaults, as `npm run worker:local` builds them.
  local = createLocalWorker(
    { ...env, PORTAL_OUTBOUND_MODE: 'mock', WORKER_JOB_TIMEOUT_MS: '2000' },
    { out: (line) => logLines.push(line), mockFaults: faultPlan, workerId: `worker-it:${tag()}` },
  );
  publicUrl = local.parsed.config.publicUrl;
  deps = { ...local.deps, db: scoped(w.company, local.deps.db) };
});

afterAll(async () => {
  await local?.close();
  await closePool();
});

describe('worker delivery against the local stack', () => {
  it('connects as the restricted portal_worker role in mock mode', async () => {
    expect(local.parsed.config.outboundMode).toBe('mock');
    expect(new URL(local.parsed.connections.databaseUrl).username).toBe('portal_worker');
    // Only worker_api functions can be called through the worker's database handle.
    await expect(local.deps.db.call('request_get', [])).rejects.toThrow('db_unknown_function');
  });

  it("delivers an approved request's ticket through the mock helpdesk and links it", async () => {
    const request = await approvedRequest();
    expect((await link(request.id)).state).not.toBe('linked');

    expect(await settle(request.eventId)).toBe('delivered');
    const tickets = await mockTickets(request.reference);
    expect(tickets).toHaveLength(1);
    expect(await link(request.id)).toEqual({ state: 'linked', external_ref: tickets[0] });
  });

  it('mails an invitation whose single-use token is only in the URL fragment', async () => {
    const email = `nia.newstarter.${tag()}@${w.domain}`;
    const created = await api(admin, 'invitation_create', {
      p_ctx: admin.ctx, p_key: key(), p_payload: { email, displayName: 'Nia Newstarter', roles: ['requester'] },
    });
    await providerUser('Nia Newstarter', w.domain, email);
    await api(admin, 'invitation_ready', { p_ctx: admin.ctx, p_payload: { invitationId: created.id } });
    const eventId = await one<string>(
      "select id from portal.outbox_events where company_id = $1 and dedupe_key = $2", [w.company, `invitation.send:${created.id}`]);
    const since = Date.now();

    expect(await settle(eventId)).toBe('delivered');
    expect(await one<string>('select state from portal.invitations where id = $1', [created.id])).toBe('sent');

    let mails = await mailFor(LOCAL_MAIL, email, since);
    for (let i = 0; i < 20 && mails.length === 0; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 250));
      mails = await mailFor(LOCAL_MAIL, email, since);
    }
    expect(mails).toHaveLength(1);
    const escaped = publicUrl.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
    const match = new RegExp(`${escaped}/invite#([A-Za-z0-9_-]{32,128})(?![A-Za-z0-9_=-])`).exec(mails[0]!.text);
    expect(match).not.toBeNull();
    const token = match![1]!;
    expect(mails[0]!.text).not.toContain(`?${token}`);
    // The database holds only the digest of the mailed token; the log holds neither.
    const stored = await one<Buffer>('select token_digest from portal.invitations where id = $1', [created.id]);
    expect(stored.toString('hex')).toBe(createHash('sha256').update(token, 'utf8').digest('hex'));
    expect(logLines.join('\n')).not.toContain(token);
    expect(logLines.join('\n')).not.toContain(email);
  });

  it('holds a ticket whose answer timed out after the send as unknown, and never sends it twice', async () => {
    const request = await approvedRequest();
    faults.set(request.reference, ['timeout_after_send']);

    expect(await settle(request.eventId)).toBe('unknown');
    expect(await mockTickets(request.reference)).toHaveLength(1);
    expect((await link(request.id)).state).toBe('needs_review');
    expect(await one<string>('select last_error_code from portal.outbox_events where id = $1', [request.eventId])).toBe('timeout');
    expect(await one<number>(
      "select count(*)::int from portal.alerts where company_id = $1 and object_id = $2 and kind = 'delivery_ambiguous' and state = 'open'",
      [w.company, request.id])).toBe(1);

    // Further runs neither claim it again nor create another ticket.
    const again = await tick();
    expect(again.errors).toEqual([]);
    expect(await eventState(request.eventId)).toBe('unknown');
    expect(await mockTickets(request.reference)).toHaveLength(1);

    // Once the database lets the look-up run (its two-minute wait is skipped here), the
    // worker finds the one ticket by reference and links it.
    await sql('update portal.outbox_events set available_at = now() where id = $1', [request.eventId]);
    const reconciled = await tick();
    expect(reconciled.reconciled).toBe(1);
    const tickets = await mockTickets(request.reference);
    expect(tickets).toHaveLength(1);
    expect(await link(request.id)).toEqual({ state: 'linked', external_ref: tickets[0] });
    expect(await eventState(request.eventId)).toBe('delivered');
  });
});
