// Sign-in: email one-time code, then authenticator code. Invite-only: the provider never
// creates a user from a sign-in attempt, and every answer is the same whether or not the
// address is known.
import { z } from 'zod';
import type { GatewayConfig } from '../config.ts';
import { csrfTokenFor, digestOf, throttleKey } from '../crypto.ts';
import { HttpError, clearedCookie, log, sleep, unauthenticated } from '../http.ts';
import { Out, defineRoute, type Route, type RouteContext } from '../router.ts';
import { accessToken, rotation, seal, type Live } from '../session.ts';
import { storeCall } from '../store.ts';
import {
  enrolTotp, providerLogout, removeOwnFactor, sendEmailCode, verifyEmailCode, verifyTotp,
} from '../upstream.ts';

const email = z.string().trim().min(3).max(254);
const code6 = z.string().regex(/^[0-9]{6}$/);

interface Throttle {
  allowed: boolean;
  retry_after: number;
}

async function throttle(config: GatewayConfig, scope: string, value: string, windowSeconds: number, limit: number, blockSeconds: number): Promise<void> {
  const result = await storeCall<Throttle>(config, 'throttle_hit', [scope, throttleKey(config, scope, value), windowSeconds, limit, blockSeconds]);
  if (!result.allowed) {
    throw new HttpError(429, 'throttled', null, { 'Retry-After': String(Math.max(1, Math.min(3600, Math.ceil(result.retry_after ?? 60)))) });
  }
}

function clientLabel(request: Request): string {
  const agent = request.headers.get('user-agent') ?? '';
  const browser = /Edg\//.test(agent) ? 'Edge' : /Firefox\//.test(agent) ? 'Firefox' : /Chrome\//.test(agent) ? 'Chrome' : /Safari\//.test(agent) ? 'Safari' : 'Browser';
  const system = /Windows/.test(agent) ? 'Windows' : /Android/.test(agent) ? 'Android' : /iPhone|iPad/.test(agent) ? 'iOS' : /Mac OS X/.test(agent) ? 'macOS' : /Linux/.test(agent) ? 'Linux' : 'device';
  return `${browser} on ${system}`;
}

function need(c: RouteContext): Live {
  if (!c.live) throw unauthenticated();
  return c.live;
}

/** What the browser needs to know about where sign-in stands. Nothing about any company. */
function stateBody(config: GatewayConfig, handle: string, next: string): Record<string, unknown> {
  return { next, csrf: csrfTokenFor(config, handle) };
}

export const authRoutes: Route[] = [
  defineRoute('GET', '/session', {
    summary: 'Where sign-in stands for this browser, and the request-forgery token.',
    tag: 'Sign-in',
    access: 'public',
    passive: true,
    async handler(c) {
      if (!c.live) return { next: 'none', csrf: null };
      return stateBody(c.config, c.live.handle, c.live.row.next_step);
    },
  }),

  defineRoute('POST', '/auth/code', {
    summary: 'Ask for an email sign-in code. The answer is the same for any address.',
    tag: 'Sign-in',
    access: 'public',
    body: z.strictObject({ email }),
    async handler(c: RouteContext<{ email: string }>) {
      const started = Date.now();
      const address = c.body.email.toLowerCase();
      await throttle(c.config, 'code.ip', c.clientIp, 600, 30, 600);
      await throttle(c.config, 'code.email', address, 900, 8, 900);

      const source = throttleKey(c.config, 'source', c.clientIp);
      const label = clientLabel(c.request);
      let handle = c.live?.row.stage === 'challenge' && c.live.row.email === address ? c.live.handle : null;
      let cookie: string | undefined;
      let begun: { send: boolean } | null = null;
      if (handle) {
        begun = await storeCall<{ send: boolean }>(c.config, 'challenge_begin', [digestOf(handle), address, label, source]).catch(() => null);
      }
      if (!begun) {
        const next = rotation();
        handle = next.handle;
        cookie = next.cookie;
        begun = await storeCall<{ send: boolean }>(c.config, 'challenge_begin', [next.digest, address, label, source]);
      }
      if (begun.send) {
        // Sent after the response is on its way, so a known address is not slower to answer.
        c.defer(sendEmailCode(c.config, address).then((ok) => {
          if (!ok) log('warn', 'auth.code_not_sent', { correlationId: c.correlationId });
        }));
      }
      const wait = c.config.authFloorMs - (Date.now() - started);
      if (wait > 0) await sleep(wait);
      return new Out({ body: stateBody(c.config, handle as string, 'code'), ...(cookie ? { cookie } : {}) });
    },
  }),

  defineRoute('POST', '/auth/verify', {
    summary: 'Check the emailed code. On success the session moves to the authenticator step.',
    tag: 'Sign-in',
    access: 'session',
    body: z.strictObject({ code: code6 }),
    async handler(c: RouteContext<{ code: string }>) {
      const started = Date.now();
      const live = need(c);
      const floor = async (): Promise<void> => {
        const wait = c.config.authFloorMs - (Date.now() - started);
        if (wait > 0) await sleep(wait);
      };
      await throttle(c.config, 'verify.ip', c.clientIp, 600, 60, 600);
      const state = await storeCall<{ email: string | null; locked: boolean } | null>(c.config, 'challenge_state', [live.digest]);
      if (!state || state.locked || !state.email) {
        await floor();
        throw new HttpError(401, 'invalid_code');
      }
      const grant = await verifyEmailCode(c.config, state.email, c.body.code);
      if (!grant) {
        await storeCall(c.config, 'challenge_failed', [live.digest, c.correlationId]);
        await floor();
        throw new HttpError(401, 'invalid_code');
      }
      const next = rotation();
      const sealed = seal(c.config, grant);
      const promoted = await storeCall<{ next: string }>(c.config, 'session_promote', [
        live.digest, next.digest, grant.userId, grant.sessionId, sealed.ciphertext, sealed.version, grant.expiresAt, c.correlationId,
      ]);
      await floor();
      if (promoted.next === 'no_access') {
        // A valid code for an address with no portal access: nothing to show, nothing to keep.
        c.defer(providerLogout(c.config, grant.access));
        return new Out({ body: { next: 'no_access', csrf: null }, cookie: clearedCookie() });
      }
      return new Out({ body: stateBody(c.config, next.handle, promoted.next), cookie: next.cookie });
    },
  }),

  defineRoute('POST', '/auth/invitation', {
    summary: 'Accept an invitation. Only a signed-in POST consumes it; opening the link does not.',
    tag: 'Sign-in',
    access: 'session',
    body: z.strictObject({ token: z.string().regex(/^[A-Za-z0-9_-]{32,128}$/) }),
    async handler(c: RouteContext<{ token: string }>) {
      const live = need(c);
      if (live.row.stage === 'challenge') throw unauthenticated();
      await throttle(c.config, 'invite.session', live.row.session_id, 600, 10, 600);
      const next = rotation();
      const result = await storeCall<{ accepted: boolean; next: string; rotated: boolean }>(c.config, 'invitation_accept', [
        live.digest, next.digest, digestOf(c.body.token), c.correlationId,
      ]);
      const handle = result.rotated ? next.handle : live.handle;
      return new Out({
        body: { accepted: result.accepted, ...stateBody(c.config, handle, result.next) },
        ...(result.rotated ? { cookie: next.cookie } : {}),
      });
    },
  }),

  defineRoute('POST', '/auth/factor/enrol', {
    summary: 'Start authenticator enrolment and return the setup secret once.',
    tag: 'Sign-in',
    access: 'session',
    async handler(c) {
      const live = need(c);
      if (live.row.stage !== 'email_verified') throw unauthenticated();
      const begun = await storeCall<{ allowed: boolean; stale_factor_id: string | null }>(c.config, 'enrol_begin', [live.digest]);
      if (!begun.allowed) throw new HttpError(409, 'conflict', 'enrolment_not_available');
      const access = await accessToken(c.config, live);
      if (begun.stale_factor_id) await removeOwnFactor(c.config, access, begun.stale_factor_id);
      const enrolment = await enrolTotp(c.config, access, `Portal ${new Date().toISOString().slice(0, 10)}`);
      await storeCall(c.config, 'enrol_set_pending', [live.digest, enrolment.factorId]);
      return { secret: enrolment.secret, uri: enrolment.uri, qr: enrolment.qrSvg };
    },
  }),

  defineRoute('POST', '/auth/factor/verify', {
    summary: 'Check an authenticator code: completes enrolment or completes sign-in.',
    tag: 'Sign-in',
    access: 'session',
    body: z.strictObject({ code: code6 }),
    async handler(c: RouteContext<{ code: string }>) {
      const live = need(c);
      if (live.row.stage !== 'email_verified') throw unauthenticated();
      await throttle(c.config, 'totp.session', live.row.session_id, 600, 12, 600);
      const access = await accessToken(c.config, live);
      const step = live.row.next_step;

      if (step === 'enrol') {
        const factorId = live.row.pending_factor_id;
        if (!factorId) throw new HttpError(409, 'conflict', 'enrolment_not_started');
        const grant = await verifyTotp(c.config, access, factorId, c.body.code);
        if (!grant) {
          await storeCall(c.config, 'totp_failed', [live.digest, c.correlationId]);
          throw new HttpError(401, 'invalid_code');
        }
        const sealed = seal(c.config, grant);
        const registered = await storeCall<{ next: string }>(c.config, 'binding_register', [
          live.digest, sealed.ciphertext, sealed.version, grant.expiresAt, c.correlationId,
        ]);
        // Enrolment alone opens nothing: an independent person must approve the binding.
        return stateBody(c.config, live.handle, registered.next);
      }

      if (step === 'challenge') {
        const factorId = await storeCall<string | null>(c.config, 'approved_factor', [live.digest]);
        if (!factorId) throw unauthenticated();
        const grant = await verifyTotp(c.config, access, factorId, c.body.code);
        if (!grant) {
          await storeCall(c.config, 'totp_failed', [live.digest, c.correlationId]);
          throw new HttpError(401, 'invalid_code');
        }
        const next = rotation();
        const sealed = seal(c.config, grant);
        await storeCall(c.config, 'session_activate', [
          live.digest, next.digest, sealed.ciphertext, sealed.version, grant.expiresAt, c.correlationId,
        ]);
        return new Out({ body: stateBody(c.config, next.handle, 'active'), cookie: next.cookie });
      }

      throw new HttpError(409, 'conflict', 'not_expected');
    },
  }),

  defineRoute('POST', '/auth/step-up', {
    summary: 'Re-check the authenticator before a sensitive action.',
    tag: 'Sign-in',
    access: 'active',
    body: z.strictObject({ code: code6 }),
    async handler(c: RouteContext<{ code: string }>) {
      const live = need(c);
      await throttle(c.config, 'totp.session', live.row.session_id, 600, 12, 600);
      const factorId = await storeCall<string | null>(c.config, 'approved_factor', [live.digest]);
      if (!factorId) throw unauthenticated();
      const grant = await verifyTotp(c.config, await accessToken(c.config, live), factorId, c.body.code);
      if (!grant) {
        await storeCall(c.config, 'totp_failed', [live.digest, c.correlationId]);
        throw new HttpError(401, 'invalid_code');
      }
      const next = rotation();
      const sealed = seal(c.config, grant);
      const ok = await storeCall<boolean>(c.config, 'session_step_up', [
        live.digest, next.digest, sealed.ciphertext, sealed.version, grant.expiresAt, c.correlationId,
      ]);
      if (!ok) throw unauthenticated();
      return new Out({ body: stateBody(c.config, next.handle, 'active'), cookie: next.cookie });
    },
  }),

  defineRoute('POST', '/auth/logout', {
    summary: 'End this session everywhere it matters and clear the cookie.',
    tag: 'Sign-in',
    access: 'public',
    async handler(c) {
      if (c.live) {
        const live = c.live;
        const access = live.row.stage === 'challenge' ? null : await accessToken(c.config, live).catch(() => null);
        await storeCall(c.config, 'session_revoke', [live.digest, 'logout', c.correlationId]);
        if (access) c.defer(providerLogout(c.config, access));
      }
      return new Out({ body: { next: 'none', csrf: null }, cookie: clearedCookie() });
    },
  }),
];
