// Who is calling. A person is a client-company member because their email domain is one of
// that company's domains, or IC Technology staff because it is a staff domain. This is
// worked out again on every call, so removing a domain ends access at once.
import type { GatewayConfig } from './config.ts';
import { digestOf, isHandle } from './crypto.ts';
import type { Db } from './db.ts';
import { COOKIE_NAME, readCookie } from './http.ts';

/** A session lasts at most 12 hours, and ends after 2 hours without use. */
export const SESSION_ABSOLUTE_MS = 12 * 60 * 60_000;
export const SESSION_IDLE_MS = 2 * 60 * 60_000;

export interface Me {
  email: string;
  staff: boolean;
  company: { id: string; name: string } | null;
}

export interface Session {
  handle: string;
  email: string;
}

export function domainOf(email: string): string {
  return email.slice(email.lastIndexOf('@') + 1);
}

/** The company or staff standing of an address, or null when the domain is not set up. */
export async function resolve(config: GatewayConfig, db: Db, email: string): Promise<Me | null> {
  const domain = domainOf(email);
  if (config.staffDomains.includes(domain)) return { email, staff: true, company: null };
  const rows = await db.query<{ id: string; name: string }>(
    `select c.id, c.name from portal.company_domains d join portal.companies c on c.id = d.company_id where d.domain = $1`,
    [domain],
  );
  const company = rows[0];
  return company ? { email, staff: false, company: { id: company.id, name: company.name } } : null;
}

/** The live session named by the request's cookie, or null. Touches its idle timer. */
export async function loadSession(db: Db, request: Request): Promise<Session | null> {
  const handle = readCookie(request, COOKIE_NAME);
  if (!handle || !isHandle(handle)) return null;
  const rows = await db.query<{ email: string }>(
    `update portal.sessions
        set last_seen_at = now()
      where handle_digest = $1
        and expires_at > now()
        and last_seen_at > now() - make_interval(secs => $2)
      returning email`,
    [digestOf(handle), SESSION_IDLE_MS / 1000],
  );
  const row = rows[0];
  return row ? { handle, email: row.email } : null;
}
