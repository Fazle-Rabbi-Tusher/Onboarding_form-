// The signed-in person: profile, company contexts and their own sessions.
import { z } from 'zod';
import { csrfTokenFor } from '../crypto.ts';
import { unauthenticated } from '../http.ts';
import { Out, defineRoute, type Route, type RouteContext } from '../router.ts';
import { rotation } from '../session.ts';
import { storeCall } from '../store.ts';

export const accountRoutes: Route[] = [
  defineRoute('GET', '/me', {
    summary: 'The signed-in person, their active company and what they may do there.',
    tag: 'Account',
    access: 'active',
    handler: (c) => c.rpc('me'),
  }),
  defineRoute('GET', '/contexts', {
    summary: 'Companies this person may open.',
    tag: 'Account',
    access: 'active',
    handler: (c) => c.rpc('contexts'),
  }),
  defineRoute('POST', '/context/select', {
    summary: 'Open a company (or the IC Technology workspace). Rotates the session.',
    tag: 'Account',
    access: 'active',
    body: z.strictObject({
      companyId: z.uuid().nullable(),
      kind: z.enum(['member', 'control', 'support']).default('member'),
    }),
    async handler(c: RouteContext<{ companyId: string | null; kind: string }>) {
      if (!c.live) throw unauthenticated();
      const next = rotation();
      const selected = await storeCall<{ company_id: string | null; context_kind: string | null; context_version: number }>(
        c.config, 'context_select', [c.live.digest, next.digest, c.body.companyId, c.body.companyId ? c.body.kind : null, c.correlationId]);
      return new Out({
        body: {
          companyId: selected.company_id,
          kind: selected.context_kind,
          contextVersion: selected.context_version,
          csrf: csrfTokenFor(c.config, next.handle),
        },
        cookie: next.cookie,
      });
    },
  }),
  defineRoute('GET', '/account/sessions', {
    summary: 'This person\'s own sign-ins.',
    tag: 'Account',
    access: 'active',
    handler: (c) => c.rpc('account_sessions'),
  }),
  defineRoute('POST', '/account/sessions/:id/revoke', {
    summary: 'End one of this person\'s other sessions.',
    tag: 'Account',
    access: 'active',
    handler: (c) => c.rpc('account_session_revoke', { p_session_id: c.params.id }),
  }),
  defineRoute('POST', '/account/sessions/revoke-all', {
    summary: 'End every session for this person, including this one.',
    tag: 'Account',
    access: 'active',
    handler: (c) => c.rpc('account_revoke_all'),
  }),
];
