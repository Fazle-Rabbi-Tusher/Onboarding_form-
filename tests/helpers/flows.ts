// Request workflow steps expressed through the public api.* functions, shared by the DB tests.
import { randomBytes } from 'node:crypto';
import { api, formFor, key, localInDays, one, proof, sha256, sql, worker, workerScoped, type Actor, type World } from './db.ts';

export interface Submitted {
  id: string;
  reference: string;
  revision: number;
  state: string;
  urgent: boolean;
  ticketState: string;
}

export interface TaskView {
  id: string;
  code: string;
  kind: string;
  state: string;
  label: string;
  timing: string;
  lineNo: number | null;
  version: number;
  blockedReason: string | null;
}

export async function submit(actor: Actor, world: World, kind: string, answers: Record<string, unknown>, extra: Record<string, unknown> = {}): Promise<Submitted> {
  const form = await formFor(world.company, kind);
  return api<Submitted>(actor, 'request_submit', {
    p_ctx: actor.ctx,
    p_key: key(),
    p_payload: { kind, formId: form.id, formVersion: form.version, effectiveLocal: localInDays(7), answers, ...extra },
  });
}

export function onboardAnswers(productId: string | null, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    firstName: 'Jordan',
    lastName: 'Ellis',
    jobTitle: 'Graduate Architect',
    ...(productId ? { software: [{ productId, quantity: 1 }] } : {}),
    ...overrides,
  };
}

/** `who` is an employee id (staff with directory access) or a reference a requester types. */
export function offboardAnswers(who: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    employee: /^[0-9a-f]{8}-[0-9a-f]{4}-/.test(who) ? { employeeId: who } : { ref: who },
    lastWorkingDay: localInDays(7).slice(0, 10),
    mailboxRetention: 'retain_30_days',
    ...overrides,
  };
}

export async function decide(actor: Actor, requestId: string, decision: 'approve' | 'reject', revision: number, reason?: string): Promise<any> {
  const token = await proof(actor, 'request.decide', requestId, revision, { decision });
  return api(actor, 'request_decide', {
    p_ctx: actor.ctx,
    p_key: key(),
    p_payload: { requestId, decision, revision, ...(reason ? { reason } : {}) },
    p_proof: token,
  });
}

export async function start(actor: Actor, requestId: string): Promise<any> {
  return api(actor, 'request_start', { p_ctx: actor.ctx, p_key: key(), p_payload: { requestId } });
}

export async function detail(actor: Actor, requestId: string): Promise<any> {
  return api(actor, 'request_get', { p_ctx: actor.ctx, p_request_id: requestId });
}

export async function tasksOf(actor: Actor, requestId: string): Promise<TaskView[]> {
  const view = await detail(actor, requestId);
  return (view.tasks ?? []) as TaskView[];
}

export async function verifyTask(actor: Actor, requestId: string, task: TaskView, outcome: 'done' | 'not_applicable' | 'exception' = 'done', extra: Record<string, unknown> = {}): Promise<any> {
  return api(actor, 'request_verify_task', {
    p_ctx: actor.ctx,
    p_key: key(),
    p_payload: {
      requestId,
      taskId: task.id,
      outcome,
      expectedVersion: task.version,
      ...(outcome === 'done' ? { evidenceRef: 'CHK-1001' } : { note: 'Not needed for this person' }),
      ...extra,
    },
  });
}

export async function complete(actor: Actor, requestId: string): Promise<any> {
  return api(actor, 'request_complete', { p_ctx: actor.ctx, p_key: key(), p_payload: { requestId } });
}

export async function revise(actor: Actor, world: World, requestId: string, expectedRevision: number, kind: string, answers: Record<string, unknown>, extra: Record<string, unknown> = {}): Promise<any> {
  const form = await formFor(world.company, kind);
  return api(actor, 'request_revise', {
    p_ctx: actor.ctx,
    p_key: key(),
    p_payload: {
      requestId, expectedRevision, changeReason: 'Details corrected by the requester',
      kind, formId: form.id, formVersion: form.version, effectiveLocal: localInDays(7), answers, ...extra,
    },
  });
}

export async function cancel(actor: Actor, requestId: string, reasonCode = 'no_longer_required'): Promise<any> {
  return api(actor, 'request_cancel', { p_ctx: actor.ctx, p_key: key(), p_payload: { requestId, reasonCode } });
}

export async function cancelReview(actor: Actor, requestId: string, decision: 'confirm' | 'decline', revision: number): Promise<any> {
  const token = await proof(actor, 'request.cancel_review', requestId, revision, { decision });
  return api(actor, 'request_cancel_review', { p_ctx: actor.ctx, p_key: key(), p_payload: { requestId, decision }, p_proof: token });
}

// ---------------------------------------------------------------------------------------
// Outbox and worker steps, through worker_api.* as the worker role
// ---------------------------------------------------------------------------------------

export interface OutboxRow {
  id: string;
  kind: string;
  action: string | null;
  state: string;
  stream: string;
  dedupe_key: string;
  request_id: string | null;
  revision: number | null;
  attempts: number;
  priority: number;
  fence: string;
  last_error_code: string | null;
  available_in: number;
}

/** The company's outbox rows in queue order, optionally narrowed to a kind and a request. */
export async function outbox(company: string, kind: string | null = null, requestId: string | null = null): Promise<OutboxRow[]> {
  return sql<OutboxRow>(
    `select id, kind, action, state, stream, dedupe_key, request_id, revision, attempts, priority, fence::text as fence,
            last_error_code, round(extract(epoch from available_at - now()))::int as available_in
       from portal.outbox_events
      where company_id = $1 and ($2::text is null or kind = $2) and ($3::uuid is null or request_id = $3)
      order by seq`,
    [company, kind, requestId],
  );
}

export interface Claimed {
  id: string;
  companyId: string;
  kind: string;
  action: string | null;
  fence: number;
  attempt: number;
}

/** Claims queued deliveries, seeing only the given companies' queue rows. */
export async function claimFor(companies: string[], limit = 10, leaseSeconds = 60, name = 'test-worker'): Promise<Claimed[]> {
  return (await workerScoped<Claimed[] | null>(companies, 'claim', [name, limit, leaseSeconds])) ?? [];
}

/** Claims one named delivery (or nothing, when the queue rules do not allow it yet). */
export async function claimEvent(company: string, eventId: string, leaseSeconds = 60, name = 'test-worker'): Promise<Claimed | null> {
  const claimed = (await workerScoped<Claimed[] | null>([company], 'claim', [name, 5, leaseSeconds], [eventId])) ?? [];
  return claimed.find((c) => c.id === eventId) ?? null;
}

export async function mustClaim(company: string, eventId: string, leaseSeconds = 60, name = 'test-worker'): Promise<Claimed> {
  const claimed = await claimEvent(company, eventId, leaseSeconds, name);
  if (!claimed) throw new Error(`event ${eventId} could not be claimed`);
  return claimed;
}

export function begin(claimed: Claimed, extra: Record<string, unknown> = {}): Promise<any> {
  return worker('begin', [claimed.id, claimed.fence, extra]);
}

export function finish(claimed: Claimed, outcome: string, result: Record<string, unknown> = {}): Promise<any> {
  return worker('complete', [claimed.id, claimed.fence, outcome, result]);
}

/**
 * What the worker does for one ticket delivery with the mock helpdesk: begin, call the
 * adapter, report the outcome. Returns the begin and complete answers.
 */
export async function deliverTicket(claimed: Claimed): Promise<{ begun: any; done: any; externalRef: string | null }> {
  const begun = await begin(claimed);
  if (begun.action !== 'send') return { begun, done: null, externalRef: null };
  const t = begun.ticket;
  if (claimed.kind === 'ticket.create') {
    const created = await worker('mock_ticket_create', [begun.companyId, t.reference, t.state, t.pending]);
    const done = await finish(claimed, 'delivered', { externalRef: created.externalRef });
    return { begun, done, externalRef: created.externalRef };
  }
  await worker('mock_ticket_update', [begun.companyId, t.externalRef, t.state, t.pending]);
  const done = await finish(claimed, 'delivered', {});
  return { begun, done, externalRef: t.externalRef };
}

/** The mail worker sending one invitation: it mints the single-use token and stores only its digest. */
export async function sendInvitation(company: string, invitationId: string): Promise<{ token: string; digest: Buffer }> {
  const eventId = await one<string | null>(
    "select id from portal.outbox_events where company_id = $1 and dedupe_key = $2 and state = 'pending'",
    [company, `invitation.send:${invitationId}`],
  );
  if (!eventId) throw new Error('no pending invitation email');
  const claimed = await mustClaim(company, eventId);
  const token = randomBytes(32).toString('base64url');
  const digest = sha256(token);
  const begun = await begin(claimed, { tokenDigest: digest.toString('hex') });
  if (begun.action !== 'send') throw new Error(`invitation email was not sent: ${JSON.stringify(begun)}`);
  await finish(claimed, 'delivered', {});
  return { token, digest };
}
