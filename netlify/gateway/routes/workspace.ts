// The IC Technology workspace: operations that are not inside a single company context.
import { z } from 'zod';
import { defineRoute, type Route, type RouteContext } from '../router.ts';
import { ensureProviderUser } from '../upstream.ts';
import { afterIdentityReview, reviewBody } from './company.ts';

const id = z.uuid();
const decision = z.enum(['approve', 'reject']);

export const workspaceRoutes: Route[] = [
  defineRoute('GET', '/admin/companies', {
    summary: 'Search the companies this operator is authorised to see.', tag: 'Workspace', access: 'active',
    query: z.strictObject({
      search: z.string().max(80).optional(),
      limit: z.string().regex(/^\d{1,3}$/).transform(Number).optional(),
      offset: z.string().regex(/^\d{1,6}$/).transform(Number).optional(),
    }),
    handler: (c: RouteContext<unknown, { search?: string; limit?: number; offset?: number }>) =>
      c.rpc('admin_companies', { p_search: c.query.search ?? null, p_limit: c.query.limit ?? 25, p_offset: c.query.offset ?? 0 }),
  }),
  defineRoute('POST', '/admin/companies', {
    summary: 'Register a new client company in setup state. Configuration only, no schema change.', tag: 'Workspace', access: 'active',
    body: z.strictObject({
      displayName: z.string().min(2).max(120),
      timeZone: z.string().max(64),
      referencePrefix: z.string().regex(/^[A-Z]{2,6}$/),
    }),
    handler: (c) => c.rpc('admin_company_create', { p_payload: c.body }),
  }),
  defineRoute('GET', '/admin/grants', {
    summary: 'Time-limited support grants.', tag: 'Workspace', access: 'active',
    handler: (c) => c.rpc('support_grants_list'),
  }),
  defineRoute('POST', '/admin/grants', {
    summary: 'Request time-limited support access to one company.', tag: 'Workspace', access: 'active',
    body: z.strictObject({
      companyId: id,
      reasonCode: z.string().regex(/^[a-z_]{2,40}$/),
      reference: z.string().regex(/^[A-Za-z0-9 _.:#/-]{1,80}$/),
      hours: z.int().min(1).max(12),
      permissions: z.array(z.string().regex(/^[a-z_.]{3,40}$/)).min(1).max(20),
    }),
    handler: (c) => c.rpc('support_grant_request', { p_payload: c.body }),
  }),
  defineRoute('POST', '/admin/grants/:id/review', {
    summary: 'Approve or reject a support grant requested by someone else.', tag: 'Workspace', access: 'active',
    body: z.strictObject({ decision }),
    async handler(c: RouteContext<{ decision: string }>) {
      const proof = await c.proof('support_grant.review', c.params.id as string, null, { decision: c.body.decision });
      return c.rpc('support_grant_review', { p_payload: { grantId: c.params.id, decision: c.body.decision }, p_proof: proof });
    },
  }),
  defineRoute('POST', '/admin/grants/:id/revoke', {
    summary: 'End an approved support grant early and sign out the sessions using it.', tag: 'Workspace', access: 'active',
    async handler(c) {
      // Requesting a grant needs a fresh authenticator check; ending one needs the same. The
      // proof can only be issued within the step-up window, so a stale session is refused here
      // with step_up_required and the portal asks for a code before retrying.
      const proof = await c.proof('support_grant.review', c.params.id as string, null, { decision: 'revoke' });
      return c.rpc('support_grant_review', { p_payload: { grantId: c.params.id, decision: 'revoke' }, p_proof: proof });
    },
  }),
  defineRoute('GET', '/admin/jobs', {
    summary: 'Queue health across companies: counts and lag only.', tag: 'Workspace', access: 'active',
    handler: (c) => c.rpc('admin_jobs'),
  }),
  defineRoute('GET', '/admin/audit', {
    summary: 'Audit events for one company, or workspace events.', tag: 'Workspace', access: 'active',
    query: z.strictObject({
      companyId: id.optional(),
      limit: z.string().regex(/^\d{1,3}$/).transform(Number).optional(),
      beforeId: z.string().regex(/^\d{1,18}$/).optional(),
      action: z.string().regex(/^[a-z_.]{2,60}$/).optional(),
      result: z.enum(['success', 'denied', 'failed']).optional(),
    }),
    handler: (c) => c.rpc('admin_audit', { p_filters: c.query }),
  }),
  defineRoute('GET', '/admin/identity-reviews', {
    summary: 'Authenticator enrolments for staff and privileged roles awaiting review.', tag: 'Workspace', access: 'active',
    handler: (c) => c.rpc('admin_identity_reviews'),
  }),
  defineRoute('POST', '/admin/identity-reviews/:id/decide', {
    summary: 'Approve or reject an authenticator from the workspace.', tag: 'Workspace', access: 'active',
    body: reviewBody,
    async handler(c: RouteContext<z.infer<typeof reviewBody>>) {
      const proof = await c.proof('identity.review', c.params.id as string, null, { decision: c.body.decision });
      const result = await c.rpc<{ state: string; bindingId?: string }>('admin_identity_review_decide', {
        p_payload: { bindingId: c.params.id, ...c.body }, p_proof: proof,
      });
      return afterIdentityReview(c.config, result);
    },
  }),
  defineRoute('GET', '/admin/operators', {
    summary: 'IC Technology operators, their permissions and open proposals.', tag: 'Workspace', access: 'active',
    handler: (c) => c.rpc('admin_operators'),
  }),
  defineRoute('POST', '/admin/operators', {
    summary: 'Propose a new operator or a permission change. A second operator must approve.', tag: 'Workspace', access: 'active',
    body: z.strictObject({
      email: z.string().min(3).max(254),
      displayName: z.string().min(2).max(120),
      permissions: z.array(z.string().regex(/^control\.[a-z_.]{3,40}$/)).min(1).max(20),
    }),
    async handler(c) {
      const proposal = await c.rpc<{ id: string; state: string; email: string }>('admin_operator_propose', { p_payload: c.body });
      if (proposal.state !== 'pending_identity') return { id: proposal.id, state: proposal.state };
      await ensureProviderUser(c.config, proposal.email);
      return c.rpc('admin_operator_ready', { p_payload: { proposalId: proposal.id } });
    },
  }),
  defineRoute('POST', '/admin/operators/proposals/:id/review', {
    summary: 'Approve or reject an operator proposal made by someone else.', tag: 'Workspace', access: 'active',
    body: z.strictObject({ decision }),
    async handler(c: RouteContext<{ decision: string }>) {
      const proof = await c.proof('operator.review', c.params.id as string, null, { decision: c.body.decision });
      return c.rpc('admin_operator_review', { p_payload: { proposalId: c.params.id, decision: c.body.decision }, p_proof: proof });
    },
  }),
  defineRoute('POST', '/admin/operators/:id/disable', {
    summary: 'Disable an operator at once.', tag: 'Workspace', access: 'active',
    async handler(c) {
      const proof = await c.proof('operator.disable', c.params.id as string, null, { userId: c.params.id });
      return c.rpc('admin_operator_disable', { p_payload: { userId: c.params.id }, p_proof: proof });
    },
  }),
];
