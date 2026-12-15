// A11: protected attachments. A file becomes readable only after a clean scan verdict that
// matches the registered digest; every other path (no scanner, quarantine, wrong bytes, lost
// membership, direct Storage access) leaves it unreadable.
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { api, closePool, expectApiError, key, makeWorld, one, pool, rawAs, signIn, sql, type Actor, type World } from '../helpers/db.ts';
import { begin, decide, finish, mustClaim, onboardAnswers, submit } from '../helpers/flows.ts';

/**
 * Attachments need a platform-wide "scanner configured" flag. It is flipped only for the
 * short time a registration needs and put back exactly as it was.
 */
async function withScanner<T>(run: () => Promise<T>): Promise<T> {
  const previous = await one<boolean>("select enabled from portal_private.platform_flags where flag = 'scanner_configured'");
  await sql("update portal_private.platform_flags set enabled = true where flag = 'scanner_configured'");
  try {
    return await run();
  } finally {
    await sql("update portal_private.platform_flags set enabled = $1 where flag = 'scanner_configured'", [previous]);
  }
}

const sha = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const fileStateOf = async (id: string) =>
  (await sql<{ scan_state: string; storage_key: string | null; sha256: Buffer | null }>(
    'select scan_state, storage_key, sha256 from portal.files where id = $1', [id]))[0]!;

describe('A11 uploads', () => {
  let w: World;
  let requester: Actor;
  let requester2: Actor;
  let tech: Actor;
  let admin: Actor;
  let approver: Actor;
  let requestId: string;
  let control: Actor;

  beforeAll(async () => {
    w = await makeWorld();
    requester = await signIn(w.requester, w.company);
    requester2 = await signIn(w.requester2, w.company);
    tech = await signIn(w.tech, w.company);
    admin = await signIn(w.admin, w.company);
    approver = await signIn(w.approver, w.company);
    control = await signIn(w.op1, w.company, 'control');
    requestId = (await submit(requester, w, 'onboard', onboardAnswers(null))).id;
  });
  afterAll(closePool);

  const register = (actor: Actor, bytes: Buffer, name = 'induction.pdf', forRequest = requestId) =>
    api<{ fileId: string; quarantineKey: string; bucket: string }>(actor, 'file_register', {
      p_ctx: actor.ctx, p_key: key(),
      p_payload: { requestId: forRequest, displayName: name, mime: 'application/pdf', sizeBytes: bytes.length, sha256: sha(bytes) },
    });

  /** Registers a file and tells the system the bytes are in quarantine; returns the queued scan job. */
  async function uploaded(approved = false, bytes: Buffer = randomBytes(64)) {
    // A request takes at most five files, so every file gets a request of its own.
    const own = (await submit(requester, w, 'onboard', onboardAnswers(null))).id;
    // Technicians see only approved work.
    if (approved) await decide(approver, own, 'approve', 1);
    const reg = await withScanner(() => register(requester, bytes, 'induction.pdf', own));
    await api(requester, 'file_uploaded', { p_ctx: requester.ctx, p_payload: { fileId: reg.fileId } });
    const event = (await sql<{ id: string }>(
      "select id from portal.outbox_events where company_id = $1 and kind = 'file.scan' and payload ->> 'file_id' = $2", [w.company, reg.fileId]))[0]!;
    return { ...reg, bytes, eventId: event.id, requestId: own };
  }

  const claimAndBegin = async (eventId: string) => {
    const claimed = await mustClaim(w.company, eventId);
    const begun = await begin(claimed);
    return { claimed, begun };
  };

  const authorise = (actor: Actor, fileId: string) => api(actor, 'file_authorise', { p_ctx: actor.ctx, p_file_id: fileId });
  const storageReadable = (actor: Actor, name: string) =>
    rawAs<boolean>('authenticated', actor.claims, 'select api.storage_can_read($1)', [name]);

  it('stays off until a control operator enables attachments for the company', async () => {
    const bytes = randomBytes(32);
    // Off by default: nobody can register a file, scanner or not.
    await expectApiError(withScanner(() => register(requester, bytes)), 409, 'setup_dependency', 'attachments_disabled');
    // A company administrator cannot switch it on; only the control context can.
    const version = () => one<number>('select row_version from portal.companies where id = $1', [w.company]);
    await expectApiError(
      withScanner(async () => api(admin, 'company_update', { p_ctx: admin.ctx, p_payload: { attachmentsEnabled: true }, p_expected_version: await version() })),
      403, 'forbidden');
    expect(await one<boolean>('select attachments_enabled from portal.companies where id = $1', [w.company])).toBe(false);
    await withScanner(async () =>
      api(control, 'company_update', { p_ctx: control.ctx, p_payload: { attachmentsEnabled: true }, p_expected_version: await version() }));
    expect(await one<boolean>('select attachments_enabled from portal.companies where id = $1', [w.company])).toBe(true);
  });

  // Not run: the scanner flag is platform-wide state shared with other processes, which must not be switched off here.
  it.todo('refuses to enable attachments for a company while no scanner is configured (api.company_update, 409 scanner_not_configured)');

  it('refuses a file type that is not allowed, and a malformed digest', async () => {
    const bytes = randomBytes(16);
    await expectApiError(withScanner(() => register(requester, bytes, 'macro.exe')), 422, 'validation', 'displayName');
    await expectApiError(
      withScanner(() => api(requester, 'file_register', {
        p_ctx: requester.ctx, p_key: key(),
        p_payload: { requestId, displayName: 'a.pdf', mime: 'application/pdf', sizeBytes: 16, sha256: 'not-a-digest' } })),
      422, 'validation', 'sha256');
  });

  it('keeps a registered, uploaded file unreadable until a verdict arrives', async () => {
    const f = await uploaded();
    expect((await fileStateOf(f.fileId)).scan_state).toBe('quarantined');
    await expectApiError(authorise(requester, f.fileId), 404, 'not_found');
    await expectApiError(authorise(tech, f.fileId), 404, 'not_found');
    expect(await storageReadable(requester, f.quarantineKey)).toBe(false);
    const view = await api(requester, 'request_get', { p_ctx: requester.ctx, p_request_id: f.requestId });
    expect(view.files.find((x: any) => x.id === f.fileId)).toMatchObject({ scanState: 'quarantined', canDownload: false });
  });

  it('makes a file readable only after a clean verdict whose digest matches the registered one', async () => {
    const f = await uploaded(true);
    const { claimed, begun } = await claimAndBegin(f.eventId);
    expect(begun).toMatchObject({ action: 'send', fileId: f.fileId, uploadSha256: sha(f.bytes) });
    // The bytes are still not readable while the scan is in flight.
    await expectApiError(authorise(requester, f.fileId), 404, 'not_found');
    expect(await finish(claimed, 'delivered', { verdict: 'clean', sha256: sha(f.bytes) })).toMatchObject({ applied: true, state: 'delivered' });

    const row = await fileStateOf(f.fileId);
    expect(row.scan_state).toBe('clean');
    expect(row.storage_key).toBe(`${w.company}/requests/${f.requestId}/${f.fileId}`);
    const granted = await authorise(requester, f.fileId);
    expect(granted).toMatchObject({ fileId: f.fileId, bucket: 'client-files', storageKey: row.storage_key, sha256: sha(f.bytes), mime: 'application/pdf' });
    // The technician may read it too, once approved; another requester may not.
    expect(await authorise(tech, f.fileId)).toMatchObject({ fileId: f.fileId });
    await expectApiError(authorise(requester2, f.fileId), 404, 'not_found');
    // The storage policy helper agrees: the clean key is readable by the owner only.
    expect(await storageReadable(requester, row.storage_key!)).toBe(true);
    expect(await storageReadable(requester2, row.storage_key!)).toBe(false);
    // Each download is audited.
    const audited = await sql("select 1 from portal.audit_events where company_id = $1 and action = 'file.download' and object_id = $2", [w.company, f.fileId]);
    expect(audited.length).toBeGreaterThanOrEqual(1);
  });

  it('never makes a file readable when the scanner is offline or gives no verdict', async () => {
    const f = await uploaded();
    const first = await mustClaim(w.company, f.eventId);
    await begin(first);
    expect(await finish(first, 'retry', { errorCode: 'scanner_unavailable' })).toMatchObject({ applied: true });
    expect((await fileStateOf(f.fileId)).scan_state).toBe('quarantined');
    await expectApiError(authorise(requester, f.fileId), 404, 'not_found');
    const alert = await sql("select 1 from portal.alerts where company_id = $1 and kind = 'scanner_unavailable' and state <> 'resolved'", [w.company]);
    expect(alert).toHaveLength(1);

    // A hard failure leaves it in an error state, still unreadable.
    await sql("update portal.outbox_events set available_at = now() - interval '1 second' where id = $1", [f.eventId]);
    const second = await mustClaim(w.company, f.eventId);
    await begin(second);
    expect(await finish(second, 'failed', { errorCode: 'scanner_unavailable' })).toMatchObject({ applied: true, state: 'failed' });
    expect((await fileStateOf(f.fileId)).scan_state).toBe('error');
    await expectApiError(authorise(requester, f.fileId), 404, 'not_found');
    expect(await storageReadable(requester, (await sql<{ quarantine_key: string }>('select quarantine_key from portal.files where id = $1', [f.fileId]))[0]!.quarantine_key)).toBe(false);
  });

  it('never makes a file readable when an unclassified verdict is reported', async () => {
    const f = await uploaded();
    const { claimed } = await claimAndBegin(f.eventId);
    await finish(claimed, 'delivered', { verdict: 'maybe', sha256: sha(f.bytes) });
    expect((await fileStateOf(f.fileId)).scan_state).toBe('error');
    await expectApiError(authorise(requester, f.fileId), 404, 'not_found');
    expect(await sql("select 1 from portal.alerts where company_id = $1 and kind = 'file_integrity' and object_id = $2", [w.company, f.fileId])).toHaveLength(1);
  });

  it('never makes a quarantined (infected) file readable, to anyone', async () => {
    const f = await uploaded();
    const { claimed } = await claimAndBegin(f.eventId);
    await finish(claimed, 'delivered', { verdict: 'infected', sha256: sha(f.bytes) });
    const row = await fileStateOf(f.fileId);
    expect(row.scan_state).toBe('infected');
    expect(row.storage_key).toBeNull();
    for (const actor of [requester, tech, admin]) await expectApiError(authorise(actor, f.fileId), 404, 'not_found');
    const view = await api(requester, 'request_get', { p_ctx: requester.ctx, p_request_id: f.requestId });
    expect(view.files.find((x: any) => x.id === f.fileId)).toMatchObject({ scanState: 'infected', canDownload: false });
  });

  it('refuses a replaced digest: a clean verdict for different bytes does not release the file', async () => {
    const f = await uploaded();
    const { claimed } = await claimAndBegin(f.eventId);
    await finish(claimed, 'delivered', { verdict: 'clean', sha256: sha(randomBytes(64)) });
    const row = await fileStateOf(f.fileId);
    expect(row.scan_state).toBe('error');
    expect(row.sha256).toBeNull();
    expect(row.storage_key).toBeNull();
    await expectApiError(authorise(requester, f.fileId), 404, 'not_found');
    expect(await sql("select 1 from portal.alerts where company_id = $1 and kind = 'file_integrity' and object_id = $2", [w.company, f.fileId])).toHaveLength(1);
    // A verdict without any digest is refused the same way.
    const g = await uploaded();
    const second = await claimAndBegin(g.eventId);
    await finish(second.claimed, 'delivered', { verdict: 'clean' });
    expect((await fileStateOf(g.fileId)).scan_state).toBe('error');
  });

  it('records an integrity alert when the gateway finds served bytes differ from the recorded digest', async () => {
    const f = await uploaded();
    const { claimed } = await claimAndBegin(f.eventId);
    await finish(claimed, 'delivered', { verdict: 'clean', sha256: sha(f.bytes) });
    expect(await api(requester, 'file_integrity_report', { p_ctx: requester.ctx, p_payload: { fileId: f.fileId } })).toEqual({ reported: true });
    expect(await sql("select 1 from portal.alerts where company_id = $1 and kind = 'file_integrity' and object_id = $2", [w.company, f.fileId])).toHaveLength(1);
    await expectApiError(api(requester2, 'file_integrity_report', { p_ctx: requester2.ctx, p_payload: { fileId: f.fileId } }), 404, 'not_found');
  });

  it('does not let the browser choose where bytes go or replay a verdict on a finished file', async () => {
    const f = await uploaded();
    const reg = await sql<{ quarantine_key: string }>('select quarantine_key from portal.files where id = $1', [f.fileId]);
    expect(reg[0]!.quarantine_key).toMatch(/^_quarantine\/[0-9a-f-]{36}$/);
    const { claimed } = await claimAndBegin(f.eventId);
    await finish(claimed, 'delivered', { verdict: 'infected', sha256: sha(f.bytes) });
    // A second verdict, or a late "uploaded" call, cannot change a settled file.
    expect(await finish(claimed, 'delivered', { verdict: 'clean', sha256: sha(f.bytes) })).toMatchObject({ applied: false });
    expect((await fileStateOf(f.fileId)).scan_state).toBe('infected');
    await expectApiError(api(requester, 'file_uploaded', { p_ctx: requester.ctx, p_payload: { fileId: f.fileId } }), 409, 'conflict', 'state_changed');
    // The same file id from another company's context does not exist.
    const other = await makeWorld();
    const otherRequester = await signIn(other.requester, other.company);
    await expectApiError(api(otherRequester, 'file_uploaded', { p_ctx: otherRequester.ctx, p_payload: { fileId: f.fileId } }), 404, 'not_found');
  });

  describe('direct Storage access', () => {
    it('keeps the bucket private, with a size and type limit', async () => {
      const bucket = (await sql<{ public: boolean; file_size_limit: string; allowed_mime_types: string[] }>(
        "select public, file_size_limit::text, allowed_mime_types from storage.buckets where id = 'client-files'"))[0]!;
      expect(bucket.public).toBe(false);
      expect(Number(bucket.file_size_limit)).toBe(3145728);
      expect([...bucket.allowed_mime_types].sort()).toEqual(['application/pdf', 'image/jpeg', 'image/png']);
    });

    it('has restrictive policies for the API roles on every command, and no permissive one that lets listing through', async () => {
      const policies = await sql<{ policyname: string; permissive: string; cmd: string; roles: string[]; qual: string | null }>(
        "select policyname, permissive, cmd, roles::text[] as roles, qual from pg_policies where schemaname = 'storage' and tablename = 'objects' and (policyname like 'client_files%')");
      const restrictive = policies.filter((p) => p.permissive === 'RESTRICTIVE');
      const covers = (role: string, cmd: string) => restrictive.some((p) => p.roles.includes(role) && (p.cmd === 'ALL' || p.cmd === cmd));
      for (const role of ['anon', 'authenticated']) for (const cmd of ['SELECT', 'INSERT', 'UPDATE', 'DELETE']) expect(covers(role, cmd)).toBe(true);
      // The only permissive policies are the narrow read and write ones, both calling the guard functions.
      for (const p of policies.filter((x) => x.permissive === 'PERMISSIVE')) expect(p.qual === null || /storage_can_read/.test(p.qual)).toBe(true);
    });

    // The objects below exist only inside a transaction that is rolled back: Storage forbids
    // deleting rows directly, and the shared database must not collect stray objects.
    async function withObject<T>(run: (query: (role: string, claims: Record<string, unknown> | null, text: string, params?: unknown[]) => Promise<any[]>) => Promise<T>): Promise<T> {
      const client = await pool().connect();
      try {
        await client.query('begin');
        await client.query("insert into storage.objects (bucket_id, name) values ('client-files', $1)", [`${w.company}/requests/${requestId}/${randomUUID()}`]);
        const query = async (role: string, claims: Record<string, unknown> | null, text: string, params: unknown[] = []) => {
          await client.query('savepoint q');
          try {
            await client.query(`select set_config('request.jwt.claims', $1, true)`, [JSON.stringify(claims ?? {})]);
            await client.query(`set local role ${role}`);
            return (await client.query(text, params)).rows;
          } finally {
            await client.query('rollback to savepoint q');
            await client.query('reset role');
          }
        };
        return await run(query);
      } finally {
        await client.query('rollback').catch(() => undefined);
        client.release();
      }
    }

    it('lists no object of the bucket for an anonymous caller, a signed-in member or an operator', async () => {
      await withObject(async (query) => {
        // The owner of the table can see the object, so the zero counts below are the policies' doing.
        const seen = await query('supabase_admin', null, "select count(*)::int as n from storage.objects where bucket_id = 'client-files'");
        expect(seen[0].n).toBeGreaterThanOrEqual(1);
        for (const actor of [requester, tech, admin, control]) {
          expect((await query('authenticated', actor.claims, "select count(*)::int as n from storage.objects where bucket_id = 'client-files'"))[0].n).toBe(0);
        }
        expect((await query('anon', { role: 'anon' }, "select count(*)::int as n from storage.objects where bucket_id = 'client-files'"))[0].n).toBe(0);
      });
    });

    it('cannot write, overwrite or delete bucket objects as an API role', async () => {
      await withObject(async (query) => {
        const put = "insert into storage.objects (bucket_id, name) values ('client-files', '_quarantine/" + randomUUID() + "')";
        await expect(query('authenticated', requester.claims, put)).rejects.toThrow(/row-level security|permission denied/);
        await expect(query('anon', { role: 'anon' }, put)).rejects.toThrow(/row-level security|permission denied/);
        for (const statement of ["update storage.objects set name = name || 'x' where bucket_id = 'client-files' returning 1", "delete from storage.objects where bucket_id = 'client-files' returning 1"]) {
          const outcome = await query('authenticated', requester.claims, statement).then((rows) => rows.length, () => 0);
          expect(outcome).toBe(0);
        }
      });
    });

    it('lets the storage guard answer false without a live portal session', async () => {
      const f = await uploaded();
      const { claimed } = await claimAndBegin(f.eventId);
      await finish(claimed, 'delivered', { verdict: 'clean', sha256: sha(f.bytes) });
      const keyName = (await fileStateOf(f.fileId)).storage_key!;
      // Anonymous callers cannot even reach the api schema.
      await expectApiError(rawAs('anon', { role: 'anon' }, 'select api.storage_can_read($1)', [keyName]), 403, 'permission_denied');
      const providerOnly = { sub: w.requester.id, session_id: randomUUID(), aal: 'aal2', role: 'authenticated' };
      expect(await rawAs<boolean>('authenticated', providerOnly, 'select api.storage_can_read($1)', [keyName])).toBe(false);
      expect(await rawAs<boolean>('authenticated', requester.claims, 'select api.storage_can_read($1)', [null])).toBe(false);
    });
  });

  it('stops serving the file to a reader whose membership was revoked', async () => {
    const f = await uploaded(true);
    const { claimed } = await claimAndBegin(f.eventId);
    await finish(claimed, 'delivered', { verdict: 'clean', sha256: sha(f.bytes) });
    const keyName = (await fileStateOf(f.fileId)).storage_key!;
    // The technician reads through the work-queue permission.
    expect(await authorise(tech, f.fileId)).toMatchObject({ fileId: f.fileId });
    expect(await storageReadable(tech, keyName)).toBe(true);

    // Staff accounts are revoked by the control operator, not by the client's own administrator.
    await api(control, 'member_disable', { p_ctx: control.ctx, p_key: key(), p_payload: { userId: w.tech.id } });
    // The old session of the disabled reader gets nothing, through the API or the storage guard.
    await expect(authorise(tech, f.fileId)).rejects.toMatchObject({ status: expect.toSatisfy((n: number) => [401, 403, 404].includes(n)) });
    expect(await storageReadable(tech, keyName)).toBe(false);
    // Only the one download made before the revocation was served and audited.
    const fresh = await sql<{ n: number }>("select count(*)::int as n from portal.audit_events where company_id = $1 and action = 'file.download' and actor_id = $2 and object_id = $3", [w.company, w.tech.id, f.fileId]);
    expect(fresh[0]!.n).toBe(1);
  });

  it('stops serving the file to its owner when the requester is disabled', async () => {
    const f = await uploaded();
    const { claimed } = await claimAndBegin(f.eventId);
    await finish(claimed, 'delivered', { verdict: 'clean', sha256: sha(f.bytes) });
    const keyName = (await fileStateOf(f.fileId)).storage_key!;
    expect(await authorise(requester, f.fileId)).toMatchObject({ fileId: f.fileId });
    await api(admin, 'member_disable', { p_ctx: admin.ctx, p_key: key(), p_payload: { userId: w.requester.id } });
    await expect(authorise(requester, f.fileId)).rejects.toMatchObject({ status: expect.toSatisfy((n: number) => [401, 403, 404].includes(n)) });
    expect(await storageReadable(requester, keyName)).toBe(false);
  });
});
