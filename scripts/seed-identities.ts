// npm run db:seed:identities: creates the fictional local people through the real local
// identity service (email code, then authenticator enrolment) and loads the synthetic
// companies. The authenticator secrets are written to the git-ignored .local directory so
// `npm run local:totp` can show codes. Local only; verified before anything is created.
import { mkdirSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import pg from 'pg';
import { IDENTITY_FILE, LOCAL_DIR, LOCAL_SUPERUSER_DB, assertLocal, fail, stackStatus, type StackStatus } from './lib/local.ts';
import { awaitSendWindow, latestCode } from './lib/mail.ts';
import { nextTotp } from './lib/totp.ts';

export const PEOPLE: ReadonlyArray<{ key: string; email: string; name: string; note: string }> = [
  { key: 'op1', email: 'olivia.operator@ictechnology.example', name: 'Olivia Operator', note: 'IC Technology operator (all workspace permissions)' },
  { key: 'op2', email: 'oscar.operator@ictechnology.example', name: 'Oscar Operator', note: 'IC Technology operator (second reviewer)' },
  { key: 'tech', email: 'taylor.technician@ictechnology.example', name: 'Taylor Technician', note: 'Technician for Acacia and Banksia' },
  { key: 'tech2', email: 'toby.technician@ictechnology.example', name: 'Toby Technician', note: 'Technician for Acacia' },
  { key: 'acacia_requester', email: 'riley.requester@acacia.example', name: 'Riley Requester', note: 'Acacia requester' },
  { key: 'acacia_requester2', email: 'robin.requester@acacia.example', name: 'Robin Requester', note: 'Acacia requester (also an employee)' },
  { key: 'acacia_approver', email: 'avery.approver@acacia.example', name: 'Avery Approver', note: 'Acacia approver (may approve purchases)' },
  { key: 'acacia_approver2', email: 'ashton.approver@acacia.example', name: 'Ashton Approver', note: 'Acacia approver (may approve forwarding)' },
  { key: 'acacia_admin', email: 'alex.admin@acacia.example', name: 'Alex Admin', note: 'Acacia company admin' },
  { key: 'acacia_auditor', email: 'audrey.auditor@acacia.example', name: 'Audrey Auditor', note: 'Acacia auditor' },
  { key: 'banksia_requester', email: 'blake.requester@banksia.example', name: 'Blake Requester', note: 'Banksia requester' },
  { key: 'banksia_approver', email: 'bailey.approver@banksia.example', name: 'Bailey Approver', note: 'Banksia approver' },
  { key: 'banksia_admin', email: 'brooke.admin@banksia.example', name: 'Brooke Admin', note: 'Banksia company admin' },
];

interface Created {
  id: string;
  factorId: string;
  secret: string;
}

async function post(url: string, headers: Record<string, string>, body: unknown): Promise<{ status: number; body: Record<string, unknown> }> {
  const response = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });
  const parsed = (await response.json().catch(() => ({}))) as Record<string, unknown>;
  return { status: response.status, body: parsed };
}

/** A provider user with no authenticator yet, as an invited person is before first sign-in. */
export async function createProviderUser(status: StackStatus, email: string): Promise<string> {
  assertLocal(status.apiUrl, 'The identity service');
  if (!email.endsWith('.example')) throw new Error('Only .example addresses may be created locally.');
  const admin = { apikey: status.secretKey, Authorization: `Bearer ${status.secretKey}` };
  const created = await post(`${status.apiUrl}/auth/v1/admin/users`, admin, { email, email_confirm: true });
  if (created.status >= 300 || typeof created.body.id !== 'string') throw new Error(`Could not create the local user (${created.status}).`);
  return created.body.id;
}

/** One fictional person: provider user, verified email code, enrolled and verified authenticator. */
export async function createIdentity(status: StackStatus, email: string): Promise<Created> {
  const auth = `${status.apiUrl}/auth/v1`;
  const id = await createProviderUser(status, email);

  const since = await awaitSendWindow(email);
  const sent = await post(`${auth}/otp`, { apikey: status.publishableKey }, { email, create_user: false });
  if (sent.status >= 300) throw new Error(`The local identity service did not send a code (${sent.status}).`);
  const code = await latestCode(status.mailUrl, email, since);
  const verified = await post(`${auth}/verify`, { apikey: status.publishableKey }, { type: 'email', email, token: code });
  const access = verified.body.access_token;
  if (typeof access !== 'string') throw new Error('The local identity service did not accept the email code.');

  const bearer = { apikey: status.publishableKey, Authorization: `Bearer ${access}` };
  const factor = await post(`${auth}/factors`, bearer, { factor_type: 'totp', friendly_name: 'Local demo', issuer: 'IC Technology Portal' });
  const totpInfo = (factor.body.totp ?? {}) as Record<string, unknown>;
  if (typeof factor.body.id !== 'string' || typeof totpInfo.secret !== 'string') throw new Error('Authenticator enrolment failed.');
  const factorId = factor.body.id;
  const challenge = await post(`${auth}/factors/${factorId}/challenge`, bearer, {});
  const verify = await post(`${auth}/factors/${factorId}/verify`, bearer, { challenge_id: challenge.body.id, code: await nextTotp(totpInfo.secret) });
  if (verify.status >= 300) throw new Error('Authenticator verification failed.');
  // The enrolment session is not a portal session; end it.
  await fetch(`${auth}/logout?scope=global`, { method: 'POST', headers: { apikey: status.publishableKey, Authorization: `Bearer ${String(verify.body.access_token ?? access)}` } }).catch(() => undefined);
  return { id, factorId, secret: totpInfo.secret };
}

export async function seedIdentities(status: StackStatus): Promise<void> {
  assertLocal(LOCAL_SUPERUSER_DB, 'The database');
  const db = new pg.Client({ connectionString: LOCAL_SUPERUSER_DB });
  await db.connect();
  try {
    const existing = await db.query<{ n: string }>("select count(*)::text as n from portal_private.profiles");
    if (Number(existing.rows[0]?.n ?? '0') > 0) {
      throw new Error('The local database already has people in it. Run `npm run db:reset:local` to start clean.');
    }
    const users: Record<string, { id: string; factorId: string }> = {};
    const secrets: Record<string, { name: string; note: string; secret: string }> = {};
    console.log('Creating fictional local people (email code and authenticator each):');
    for (const person of PEOPLE) {
      const created = await createIdentity(status, person.email);
      users[person.key] = { id: created.id, factorId: created.factorId };
      secrets[person.email] = { name: person.name, note: person.note, secret: created.secret };
      console.log(`  ${person.email.padEnd(42)} ${person.note}`);
    }
    await db.query('select portal_fixture.seed($1::jsonb)', [JSON.stringify(users)]);
    mkdirSync(LOCAL_DIR, { recursive: true });
    writeFileSync(IDENTITY_FILE, `${JSON.stringify(secrets, null, 2)}\n`, { mode: 0o600 });
  } finally {
    await db.end();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const status = await stackStatus();
  if (!status) fail('The local stack is not running. Start it with `npm run local:start`.');
  await seedIdentities(status).catch((error: unknown) => fail(error instanceof Error ? error.message : 'Unexpected error'));
  console.log('Done.');
}
