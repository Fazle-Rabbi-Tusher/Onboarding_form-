// Sign-in with an emailed code. Only addresses on a company's domains or a staff domain can
// receive one.
import { z } from 'zod';
import { codeHash, clientHash, csrfTokenFor, digestOf, newCode, newHandle, safeEqual } from '../crypto.ts';
import { signInCodeEmail } from '../emails.ts';
import { HttpError, clearedCookie, log, sessionCookie } from '../http.ts';
import { SESSION_ABSOLUTE_MS, resolve } from '../identity.ts';
import { sendMail } from '../mail.ts';
import { Out, defineRoute, type RouteContext } from '../router.ts';

export const CODE_TTL_MS = 10 * 60_000;
/** Codes per address, and per client address, in any 15 minutes. */
export const CODES_PER_EMAIL = 5;
export const CODES_PER_CLIENT = 30;
/** Wrong guesses allowed against one code before it stops working. */
export const CODE_ATTEMPTS = 5;

const email = z.string().trim().toLowerCase().max(254).regex(/^[^\s@]{1,64}@[a-z0-9.-]{1,190}\.[a-z]{2,24}$/);

export const authRoutes = [
  defineRoute('GET', '/session', {
    access: 'public',
    async handler(c: RouteContext) {
      if (!c.session) return { signedIn: false, csrf: null, me: null };
      const me = await resolve(c.config, c.db, c.session.email);
      if (!me) {
        // The person's domain was removed since they signed in: end the session.
        await c.db.query('delete from portal.sessions where handle_digest = $1', [digestOf(c.session.handle)]);
        return new Out({ body: { signedIn: false, csrf: null, me: null }, cookie: clearedCookie() });
      }
      return { signedIn: true, csrf: csrfTokenFor(c.config, c.session.handle), me };
    },
  }),

  defineRoute('POST', '/auth/code', {
    access: 'public',
    body: z.strictObject({ email }),
    async handler(c: RouteContext<{ email: string }>) {
      const address = c.body.email;
      if (!(await resolve(c.config, c.db, address))) {
        throw new HttpError(422, 'domain_not_allowed', [{ field: 'email', code: 'domain_not_allowed' }]);
      }
      const client = clientHash(c.config, c.clientIp);
      const [counts] = await c.db.query<{ by_email: string; by_client: string }>(
        `select count(*) filter (where email = $1) as by_email,
                count(*) filter (where client_hash = $2) as by_client
           from portal.sign_in_codes
          where created_at > now() - interval '15 minutes'
            and (email = $1 or client_hash = $2)`,
        [address, client],
      );
      if (Number(counts?.by_email ?? 0) >= CODES_PER_EMAIL || Number(counts?.by_client ?? 0) >= CODES_PER_CLIENT) {
        throw new HttpError(429, 'rate_limited', [], { 'Retry-After': '900' });
      }
      const code = newCode();
      const [row] = await c.db.query<{ id: string }>(
        `insert into portal.sign_in_codes (email, code_hash, client_hash, expires_at)
         values ($1, $2, $3, now() + make_interval(secs => $4)) returning id`,
        [address, codeHash(c.config, address, code), client, CODE_TTL_MS / 1000],
      );
      try {
        await sendMail(c.config, signInCodeEmail(address, code));
      } catch (error) {
        await c.db.query('delete from portal.sign_in_codes where id = $1', [row?.id]);
        // The code says why (for example graph_send_403) without any address or secret.
        const problem = (error as { code?: string }).code?.slice(0, 40) ?? 'send_failed';
        log('error', 'mail.sign_in_failed', { correlationId: c.correlationId, code: problem });
        throw new HttpError(503, 'email_failed');
      }
      return { sent: true };
    },
  }),

  defineRoute('POST', '/auth/verify', {
    access: 'public',
    body: z.strictObject({ email, code: z.string().trim().regex(/^\d{6}$/) }),
    async handler(c: RouteContext<{ email: string; code: string }>) {
      const address = c.body.email;
      // Only the newest code for the address counts; asking for a new one retires the old.
      const [latest] = await c.db.query<{ id: string; code_hash: Buffer; attempts: number; expired: boolean; used: boolean }>(
        `select id, code_hash, attempts, expires_at <= now() as expired, used_at is not null as used
           from portal.sign_in_codes where email = $1 order by created_at desc, id desc limit 1`,
        [address],
      );
      if (!latest || latest.used || latest.expired) throw new HttpError(401, 'code_expired');
      if (latest.attempts >= CODE_ATTEMPTS) throw new HttpError(401, 'too_many_attempts');
      await c.db.query('update portal.sign_in_codes set attempts = attempts + 1 where id = $1', [latest.id]);
      if (!safeEqual(latest.code_hash, codeHash(c.config, address, c.body.code))) {
        throw new HttpError(401, latest.attempts + 1 >= CODE_ATTEMPTS ? 'too_many_attempts' : 'invalid_code');
      }
      const marked = await c.db.query('update portal.sign_in_codes set used_at = now() where id = $1 and used_at is null returning id', [latest.id]);
      if (marked.length === 0) throw new HttpError(401, 'code_expired');

      const me = await resolve(c.config, c.db, address);
      if (!me) throw new HttpError(422, 'domain_not_allowed', [{ field: 'email', code: 'domain_not_allowed' }]);
      const handle = newHandle();
      await c.db.query(
        `insert into portal.sessions (handle_digest, email, expires_at) values ($1, $2, now() + make_interval(secs => $3))`,
        [digestOf(handle), address, SESSION_ABSOLUTE_MS / 1000],
      );
      // Expired sessions and codes are tidied up as people sign in.
      await c.db.query(`delete from portal.sessions where expires_at < now() - interval '1 day'`);
      await c.db.query(`delete from portal.sign_in_codes where created_at < now() - interval '1 day'`);
      return new Out({ body: { signedIn: true, csrf: csrfTokenFor(c.config, handle), me }, cookie: sessionCookie(handle) });
    },
  }),

  defineRoute('POST', '/auth/logout', {
    access: 'public',
    async handler(c: RouteContext) {
      if (c.session) await c.db.query('delete from portal.sessions where handle_digest = $1', [digestOf(c.session.handle)]);
      return new Out({ body: { signedIn: false }, cookie: clearedCookie() });
    },
  }),
];
