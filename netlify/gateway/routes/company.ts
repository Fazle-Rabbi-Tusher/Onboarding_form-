// Company administration inside one company context: settings, people, identity, helpdesk
// mapping, retention, audit and exports. Used by company admins and by IC Technology
// operators who have opened the company in a control context.
import { z } from 'zod';
import { toCsv } from '../../../shared/csv.ts';
import type { GatewayConfig } from '../config.ts';
import { HttpError, fileResponse } from '../http.ts';
import { defineRoute, type Route, type RouteContext } from '../router.ts';
import { adminRemoveFactor, ensureProviderUser } from '../upstream.ts';

const id = z.uuid();
const decision = z.enum(['approve', 'reject']);
const p = (c: RouteContext): Record<string, unknown> => ({ p_ctx: c.ctx });
const limitQ = z.string().regex(/^\d{1,3}$/).transform(Number).optional();
const offsetQ = z.string().regex(/^\d{1,6}$/).transform(Number).optional();
const role = z.enum(['requester', 'approver', 'technician', 'company_admin', 'auditor']);
const reference = z.string().regex(/^[A-Za-z0-9 _.:#/-]{0,80}$/);
const evidenceRef = z.string().regex(/^[A-Za-z0-9 _.:#/-]{1,80}$/);

interface Invitation {
  id: string;
  email: string;
  state: string;
}

/**
 * An approved invitation needs a provider user before a code can ever be sent to it. The
 * address comes from the database record, never from the browser, and only after approval.
 */
async function finishInvitation(c: RouteContext, invitation: Invitation): Promise<unknown> {
  if (invitation.state !== 'pending_identity') return invitation;
  await ensureProviderUser(c.config, invitation.email);
  return c.rpc('invitation_ready', { ...p(c), p_payload: { invitationId: invitation.id } });
}

interface ReviewResult {
  state: string;
  factorIdToRemove?: string | null;
  userId?: string | null;
  bindingId?: string;
}

/** A rejected authenticator is deleted at the provider so it can never complete a sign-in. */
export async function afterIdentityReview(config: GatewayConfig, result: ReviewResult): Promise<unknown> {
  if (result.state === 'rejected' && result.factorIdToRemove && result.userId) {
    await adminRemoveFactor(config, result.userId, result.factorIdToRemove);
  }
  return { bindingId: result.bindingId, state: result.state };
}

export const reviewBody = z.strictObject({
  decision,
  channel: z.enum(['phone_on_file', 'in_person', 'video_verified']).optional(),
  reference: reference.optional(),
});

export const companyRoutes: Route[] = [
  // ---- settings -----------------------------------------------------------
  defineRoute('GET', '/company', {
    summary: 'Company settings, verified domains and the setup checklist.', tag: 'Company', access: 'active',
    handler: (c) => c.rpc('company_get', p(c)),
  }),
  defineRoute('POST', '/company', {
    summary: 'Change company settings.', tag: 'Company', access: 'active',
    body: z.strictObject({
      displayName: z.string().min(2).max(120).optional(),
      timeZone: z.string().max(64).optional(),
      ticketMode: z.enum(['on_approval', 'on_submission']).optional(),
      brandPrimary: z.string().regex(/^#[0-9a-fA-F]{6}$/).optional(),
      brandLogoText: z.string().max(40).nullable().optional(),
      emergencyProcedure: z.string().max(600).nullable().optional(),
      urgentAckMinutes: z.int().min(5).max(240).optional(),
      stockFreshnessDays: z.int().min(1).max(366).optional(),
      attachmentsEnabled: z.boolean().optional(),
      expectedVersion: z.int().min(0),
    }),
    handler: (c: RouteContext<Record<string, unknown> & { expectedVersion: number }>) => {
      const { expectedVersion, ...payload } = c.body;
      return c.rpc('company_update', { ...p(c), p_payload: payload, p_expected_version: expectedVersion });
    },
  }),
  defineRoute('POST', '/company/suspend', {
    summary: 'Suspend the company immediately. One person may act; restoring needs two.', tag: 'Company', access: 'active',
    body: z.strictObject({ reasonCode: z.string().regex(/^[a-z_]{2,40}$/) }),
    async handler(c: RouteContext<{ reasonCode: string }>) {
      const proof = await c.proof('company.suspend', c.ctx.companyId, null, { reasonCode: c.body.reasonCode });
      return c.rpc('company_suspend', { ...p(c), p_payload: c.body, p_proof: proof });
    },
  }),
  defineRoute('POST', '/company/delivery-pause', {
    summary: 'Pause or resume outbound delivery for this company.', tag: 'Company', access: 'active',
    body: z.strictObject({ paused: z.boolean() }),
    handler: (c) => c.rpc('company_delivery_pause', { ...p(c), p_payload: c.body }),
  }),
  defineRoute('POST', '/domains', {
    summary: 'Record an email domain for verification.', tag: 'Company', access: 'active',
    body: z.strictObject({ domain: z.string().min(3).max(253) }),
    handler: (c) => c.rpc('domain_add', { ...p(c), p_payload: c.body }),
  }),
  defineRoute('POST', '/domains/verify', {
    summary: 'Mark a domain verified by a second person.', tag: 'Company', access: 'active',
    body: z.strictObject({ domain: z.string().min(3).max(253), method: z.enum(['dns_txt', 'contract_record', 'existing_psa_record']) }),
    async handler(c: RouteContext<{ domain: string; method: string }>) {
      const domain = c.body.domain.trim().toLowerCase();
      const proof = await c.proof('domain.verify', c.ctx.companyId, null, { domain, method: c.body.method });
      return c.rpc('domain_verify', { ...p(c), p_payload: { domain, method: c.body.method }, p_proof: proof });
    },
  }),
  defineRoute('POST', '/domains/remove', {
    summary: 'Remove a domain.', tag: 'Company', access: 'active',
    body: z.strictObject({ domain: z.string().min(3).max(253) }),
    handler: (c) => c.rpc('domain_remove', { ...p(c), p_payload: c.body }),
  }),
  defineRoute('GET', '/contacts', {
    summary: 'Authorised, escalation, fallback and emergency contacts.', tag: 'Company', access: 'active',
    handler: (c) => c.rpc('contacts_list', p(c)),
  }),
  defineRoute('POST', '/contacts', {
    summary: 'Add a contact for verification.', tag: 'Company', access: 'active',
    body: z.strictObject({
      kind: z.enum(['authorised', 'escalation', 'fallback', 'emergency']),
      name: z.string().min(2).max(120),
      email: z.string().max(254).nullable().optional(),
      phone: z.string().max(32).nullable().optional(),
    }),
    handler: (c) => c.rpc('contact_add', { ...p(c), p_payload: c.body }),
  }),
  defineRoute('POST', '/contacts/:id/verify', {
    summary: 'Verify a contact added by someone else.', tag: 'Company', access: 'active',
    async handler(c) {
      const proof = await c.proof('contact.verify', c.params.id as string, null, { contactId: c.params.id });
      return c.rpc('contact_verify', { ...p(c), p_payload: { contactId: c.params.id }, p_proof: proof });
    },
  }),
  defineRoute('POST', '/contacts/:id/remove', {
    summary: 'Remove a contact.', tag: 'Company', access: 'active',
    handler: (c) => c.rpc('contact_remove', { ...p(c), p_payload: { contactId: c.params.id } }),
  }),

  // ---- people -------------------------------------------------------------
  defineRoute('GET', '/members', {
    summary: 'People with access to this company.', tag: 'People', access: 'active',
    handler: (c) => c.rpc('members_list', p(c)),
  }),
  defineRoute('POST', '/members/:id/disable', {
    summary: 'Remove a person\'s access to this company at once.', tag: 'People', access: 'active', idempotent: true,
    handler: (c) => c.rpc('member_disable', { ...p(c), p_key: c.key, p_payload: { userId: c.params.id } }),
  }),
  defineRoute('POST', '/members/:id/roles/revoke', {
    summary: 'Remove one role from a person.', tag: 'People', access: 'active', idempotent: true,
    body: z.strictObject({ role }),
    handler: (c: RouteContext<{ role: string }>) =>
      c.rpc('member_role_revoke', { ...p(c), p_key: c.key, p_payload: { userId: c.params.id, role: c.body.role } }),
  }),
  defineRoute('GET', '/admin/invitations', {
    summary: 'Invitations for this company.', tag: 'People', access: 'active',
    handler: (c) => c.rpc('invitations_list', p(c)),
  }),
  defineRoute('POST', '/admin/invitations', {
    summary: 'Invite a named person. Privileged roles wait for a second reviewer.', tag: 'People', access: 'active', idempotent: true,
    body: z.strictObject({ email: z.string().min(3).max(254), displayName: z.string().min(2).max(120), roles: z.array(role).min(1).max(5) }),
    async handler(c) {
      const invitation = await c.rpc<Invitation>('invitation_create', { ...p(c), p_key: c.key, p_payload: c.body });
      return finishInvitation(c, invitation);
    },
  }),
  defineRoute('POST', '/admin/invitations/:id/review', {
    summary: 'Approve or reject an invitation proposed by someone else.', tag: 'People', access: 'active', idempotent: true,
    body: z.strictObject({ decision }),
    async handler(c: RouteContext<{ decision: string }>) {
      const proof = await c.proof('invitation.review', c.params.id as string, null, { decision: c.body.decision });
      const invitation = await c.rpc<Invitation>('invitation_review', {
        ...p(c), p_key: c.key, p_payload: { invitationId: c.params.id, decision: c.body.decision }, p_proof: proof,
      });
      return finishInvitation(c, invitation);
    },
  }),
  defineRoute('POST', '/admin/invitations/:id/reissue', {
    summary: 'Replace an unused invitation with a new single-use link.', tag: 'People', access: 'active', idempotent: true,
    async handler(c) {
      const invitation = await c.rpc<Invitation>('invitation_reissue', { ...p(c), p_key: c.key, p_payload: { invitationId: c.params.id } });
      return finishInvitation(c, invitation);
    },
  }),
  defineRoute('POST', '/admin/invitations/:id/revoke', {
    summary: 'Revoke an invitation.', tag: 'People', access: 'active',
    handler: (c) => c.rpc('invitation_revoke', { ...p(c), p_payload: { invitationId: c.params.id } }),
  }),
  defineRoute('GET', '/control-changes', {
    summary: 'Two-person changes waiting for review.', tag: 'People', access: 'active',
    handler: (c) => c.rpc('control_changes_list', p(c)),
  }),
  defineRoute('POST', '/control-changes', {
    summary: 'Propose a two-person change (roles, authorities, reactivation, forwarding policy).', tag: 'People', access: 'active', idempotent: true,
    body: z.strictObject({
      kind: z.string().regex(/^[a-z_]{3,40}$/),
      userId: id.optional(),
      roles: z.array(role).max(5).optional(),
      authority: z.string().regex(/^[a-z_.]{3,40}$/).optional(),
      allowed: z.boolean().optional(),
      reference: reference.optional(),
    }),
    handler: (c) => c.rpc('control_change_propose', { ...p(c), p_key: c.key, p_payload: c.body }),
  }),
  defineRoute('POST', '/control-changes/:id/review', {
    summary: 'Approve or reject a change proposed by someone else.', tag: 'People', access: 'active', idempotent: true,
    body: z.strictObject({ decision }),
    async handler(c: RouteContext<{ decision: string }>) {
      const proof = await c.proof('control_change.review', c.params.id as string, null, { decision: c.body.decision });
      return c.rpc('control_change_review', { ...p(c), p_key: c.key, p_payload: { changeId: c.params.id, decision: c.body.decision }, p_proof: proof });
    },
  }),
  defineRoute('GET', '/identity-reviews', {
    summary: 'Authenticator enrolments waiting for an independent check.', tag: 'People', access: 'active',
    handler: (c) => c.rpc('identity_reviews_list', p(c)),
  }),
  defineRoute('POST', '/identity-reviews/:id/decide', {
    summary: 'Approve or reject an authenticator after checking the person by a recorded channel.', tag: 'People', access: 'active', idempotent: true,
    body: reviewBody,
    async handler(c: RouteContext<z.infer<typeof reviewBody>>) {
      const proof = await c.proof('identity.review', c.params.id as string, null, { decision: c.body.decision });
      const result = await c.rpc<ReviewResult>('identity_review_decide', {
        ...p(c), p_key: c.key, p_payload: { bindingId: c.params.id, ...c.body }, p_proof: proof,
      });
      return afterIdentityReview(c.config, result);
    },
  }),
  defineRoute('GET', '/recovery', {
    summary: 'Account recovery cases.', tag: 'People', access: 'active',
    handler: (c) => c.rpc('recovery_list', p(c)),
  }),
  defineRoute('POST', '/recovery', {
    summary: 'Open a reviewed recovery: freezes access and removes the old authenticator.', tag: 'People', access: 'active', idempotent: true,
    body: z.strictObject({ userId: id }),
    async handler(c: RouteContext<{ userId: string }>) {
      const proof = await c.proof('recovery.open', c.body.userId, null, { userId: c.body.userId });
      const result = await c.rpc<{ caseId: string; state: string; factorIdToRemove?: string | null }>('recovery_open', {
        ...p(c), p_key: c.key, p_payload: c.body, p_proof: proof,
      });
      if (result.factorIdToRemove) await adminRemoveFactor(c.config, c.body.userId, result.factorIdToRemove);
      return { caseId: result.caseId, state: result.state };
    },
  }),
  defineRoute('POST', '/recovery/:id/verify', {
    summary: 'Record that the person was verified by an independent channel.', tag: 'People', access: 'active', idempotent: true,
    body: z.strictObject({ channel: z.enum(['phone_on_file', 'in_person', 'video_verified']) }),
    handler: (c: RouteContext<{ channel: string }>) =>
      c.rpc('recovery_verify', { ...p(c), p_key: c.key, p_payload: { caseId: c.params.id, channel: c.body.channel } }),
  }),

  // ---- helpdesk mapping, delivery, alerts ---------------------------------
  defineRoute('GET', '/admin/mappings', {
    summary: 'Helpdesk destinations for this company.', tag: 'Helpdesk', access: 'active',
    handler: (c) => c.rpc('mappings_list', p(c)),
  }),
  defineRoute('POST', '/admin/mappings', {
    summary: 'Propose a helpdesk destination. Credentials are named by reference only.', tag: 'Helpdesk', access: 'active', idempotent: true,
    body: z.strictObject({
      adapter: z.enum(['mock', 'email', 'connectwise']),
      destination: z.record(z.string().max(40), z.union([z.string().max(254), z.number(), z.boolean()])),
      secretRef: z.string().regex(/^[A-Za-z0-9_-]{3,64}$/).nullable().optional(),
    }),
    handler: (c) => c.rpc('mapping_propose', { ...p(c), p_key: c.key, p_payload: c.body }),
  }),
  defineRoute('POST', '/admin/mappings/:id/review', {
    summary: 'Approve or reject a destination proposed by someone else.', tag: 'Helpdesk', access: 'active', idempotent: true,
    body: z.strictObject({ decision, version: z.int().min(1) }),
    async handler(c: RouteContext<{ decision: string; version: number }>) {
      const proof = await c.proof('mapping.review', c.params.id as string, c.body.version, { decision: c.body.decision });
      return c.rpc('mapping_review', { ...p(c), p_key: c.key, p_payload: { mappingId: c.params.id, decision: c.body.decision }, p_proof: proof });
    },
  }),
  defineRoute('POST', '/admin/mappings/:id/revoke', {
    summary: 'Revoke a destination. Delivery stops at once.', tag: 'Helpdesk', access: 'active',
    handler: (c) => c.rpc('mapping_revoke', { ...p(c), p_payload: { mappingId: c.params.id } }),
  }),
  defineRoute('POST', '/admin/mappings/:id/check', {
    summary: 'Connection check that sends nothing.', tag: 'Helpdesk', access: 'active',
    handler: (c) => c.rpc('mapping_check', { ...p(c), p_payload: { mappingId: c.params.id } }),
  }),
  defineRoute('GET', '/reconciliation', {
    summary: 'Items whose outcome is uncertain and needs a person.', tag: 'Helpdesk', access: 'active',
    query: z.strictObject({ state: z.string().regex(/^[a-z_]{2,20}$/).optional(), kind: z.string().regex(/^[a-z_.]{2,40}$/).optional(), limit: limitQ, offset: offsetQ }),
    handler: (c) => c.rpc('reconciliation_list', { ...p(c), p_filters: c.query }),
  }),
  defineRoute('POST', '/reconciliation/:id/claim', {
    summary: 'Take a reconciliation item.', tag: 'Helpdesk', access: 'active',
    handler: (c) => c.rpc('reconciliation_claim', { ...p(c), p_payload: { itemId: c.params.id } }),
  }),
  defineRoute('POST', '/reconciliation/:id/resolve', {
    summary: 'Resolve a reconciliation item with evidence.', tag: 'Helpdesk', access: 'active',
    body: z.strictObject({ resolution: z.string().regex(/^[a-z_]{2,40}$/), evidenceRef: evidenceRef.optional() }),
    handler: (c) => c.rpc('reconciliation_resolve', { ...p(c), p_payload: { itemId: c.params.id, ...(c.body as object) } }),
  }),
  defineRoute('GET', '/alerts', {
    summary: 'Operational alerts for this company.', tag: 'Helpdesk', access: 'active',
    query: z.strictObject({ state: z.string().regex(/^[a-z_]{2,20}$/).optional(), limit: limitQ }),
    handler: (c) => c.rpc('alerts_list', { ...p(c), p_filters: c.query }),
  }),
  defineRoute('POST', '/alerts/:id', {
    summary: 'Acknowledge or resolve an alert.', tag: 'Helpdesk', access: 'active',
    body: z.strictObject({ action: z.enum(['acknowledge', 'resolve']) }),
    handler: (c: RouteContext<{ action: string }>) => c.rpc('alert_update', { ...p(c), p_payload: { alertId: c.params.id, action: c.body.action } }),
  }),
  defineRoute('GET', '/jobs', {
    summary: 'Outbound jobs for this company.', tag: 'Helpdesk', access: 'active',
    query: z.strictObject({ state: z.string().regex(/^[a-z_]{2,20}$/).optional(), kind: z.string().regex(/^[a-z_.]{2,40}$/).optional(), limit: limitQ, offset: offsetQ }),
    handler: (c) => c.rpc('jobs_list', { ...p(c), p_filters: c.query }),
  }),
  defineRoute('POST', '/jobs/:id/retry', {
    summary: 'Retry a failed job that is safe to repeat.', tag: 'Helpdesk', access: 'active',
    handler: (c) => c.rpc('job_retry', { ...p(c), p_payload: { eventId: c.params.id } }),
  }),

  // ---- retention, audit, exports -----------------------------------------
  defineRoute('GET', '/retention', {
    summary: 'Retention periods, legal holds and the last purge.', tag: 'Records', access: 'active',
    handler: (c) => c.rpc('retention_get', p(c)),
  }),
  defineRoute('POST', '/retention', {
    summary: 'Set one retention period.', tag: 'Records', access: 'active',
    body: z.strictObject({ category: z.string().regex(/^[a-z_]{3,40}$/), retainDays: z.int().min(1).max(3660) }),
    async handler(c: RouteContext<{ category: string; retainDays: number }>) {
      const proof = await c.proof('retention.set', c.ctx.companyId, null, c.body);
      return c.rpc('retention_set', { ...p(c), p_payload: c.body, p_proof: proof });
    },
  }),
  defineRoute('POST', '/retention/defaults', {
    summary: 'Fill in any missing retention periods with the documented defaults.', tag: 'Records', access: 'active',
    async handler(c) {
      const proof = await c.proof('retention.defaults', c.ctx.companyId, null, {});
      return c.rpc('retention_defaults', { ...p(c), p_proof: proof });
    },
  }),
  defineRoute('POST', '/legal-holds', {
    summary: 'Place a legal hold. Held records are never purged.', tag: 'Records', access: 'active',
    body: z.strictObject({
      scope: z.enum(['company', 'request', 'employee']),
      objectId: id.nullable().optional(),
      reasonCode: z.enum(['litigation', 'investigation', 'regulator_request', 'privacy_request', 'other']),
      reference: reference.optional(),
    }),
    handler: (c) => c.rpc('legal_hold_place', { ...p(c), p_payload: c.body }),
  }),
  defineRoute('POST', '/legal-holds/:id/release', {
    summary: 'Release a hold placed by someone else.', tag: 'Records', access: 'active',
    async handler(c) {
      const proof = await c.proof('legal_hold.release', c.params.id as string, null, { holdId: c.params.id });
      return c.rpc('legal_hold_release', { ...p(c), p_payload: { holdId: c.params.id }, p_proof: proof });
    },
  }),
  defineRoute('GET', '/audit', {
    summary: 'Audit events for this company, newest first.', tag: 'Records', access: 'active',
    query: z.strictObject({
      limit: limitQ,
      beforeId: z.string().regex(/^\d{1,18}$/).optional(),
      action: z.string().regex(/^[a-z_.]{2,60}$/).optional(),
      result: z.enum(['success', 'denied', 'failed']).optional(),
      from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
      to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
      objectId: id.optional(),
      actorId: id.optional(),
    }),
    handler: (c) => c.rpc('audit_list', { ...p(c), p_filters: c.query }),
  }),
  defineRoute('GET', '/audit/verify', {
    summary: 'Check the audit chain has not been altered.', tag: 'Records', access: 'active',
    handler: (c) => c.rpc('audit_verify', p(c)),
  }),
  defineRoute('POST', '/exports', {
    summary: 'Create and download one CSV export. Each export can be retrieved once.', tag: 'Records', access: 'active', idempotent: true,
    body: z.strictObject({
      kind: z.enum(['audit_csv', 'requests_csv', 'stock_csv']),
      from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
      to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
    }),
    async handler(c: RouteContext<{ kind: string; from?: string; to?: string }>) {
      const proof = await c.proof('export.create', null, null, { kind: c.body.kind });
      const created = await c.rpc<{ exportId: string; replayed?: boolean }>('export_create', { ...p(c), p_key: c.key, p_payload: c.body, p_proof: proof });
      const data = await c.rpc<{ kind: string; columns: string[]; rows: unknown[][]; truncated: boolean }>('export_rows', { ...p(c), p_export_id: created.exportId });
      if (!Array.isArray(data.columns) || !Array.isArray(data.rows)) throw new HttpError(503, 'unavailable');
      const bytes = new TextEncoder().encode(toCsv(data.columns, data.rows));
      const stamp = new Date().toISOString().slice(0, 10);
      const response = fileResponse(bytes, 'text/csv; charset=utf-8', `${data.kind.replace(/_csv$/, '')}-${stamp}.csv`, c.correlationId);
      response.headers.set('X-Export-Truncated', data.truncated ? 'true' : 'false');
      return response;
    },
  }),
];
