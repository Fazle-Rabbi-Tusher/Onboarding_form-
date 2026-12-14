// Request workflow steps expressed through the public api.* functions, shared by the DB tests.
import { api, formFor, key, localInDays, proof, type Actor, type World } from './db.ts';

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
