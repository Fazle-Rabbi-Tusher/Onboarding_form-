// The worker's run loop and outcome rules, driven through `runTask` with in-memory stand-ins.
import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { localWorkerSettings } from '../../scripts/worker-local.ts';
import { scriptedMockFaults } from '../../supabase/functions/_shared/worker/helpdesk/mock.ts';
import { handleWorkerRequest } from '../../supabase/functions/_shared/worker/http.ts';
import { sendAll } from '../../supabase/functions/_shared/worker/mail/send.ts';
import { runTask, type RunSummary } from '../../supabase/functions/_shared/worker/run.ts';
import { parseWorkerConfig } from '../../supabase/functions/_shared/worker/config.ts';
import { silentLogger as silent } from '../../supabase/functions/_shared/worker/logger.ts';
import {
  UUIDS,
  captureLog,
  claimed,
  fakeDb,
  fakeMailer,
  localConfig,
  makeDeps,
  ticketInstruction,
  type FakeDb,
} from '../fixtures/worker/harness.ts';

/** A claim that hands out the given jobs once, then nothing. */
function claimOnce(db: FakeDb, ...jobs: Array<Record<string, unknown>>): void {
  let given = false;
  db.on('claim', () => {
    if (given) return [];
    given = true;
    return jobs;
  });
}

function completions(db: FakeDb): Array<{ outcome: unknown; result: Record<string, unknown> }> {
  return db.callsTo('complete').map((args) => ({ outcome: args[2], result: args[3] as Record<string, unknown> }));
}

function invitationInstruction(): Record<string, unknown> {
  return {
    action: 'send',
    kind: 'invitation.send',
    template: 'invitation',
    recipients: [{ email: 'nia.newstarter@client.example', name: 'Nia Newstarter' }],
    message: { companyName: 'Acacia Architects', expiresAt: '2026-12-15T01:00:00+00:00', invitationId: UUIDS.request },
    eventId: UUIDS.event,
    companyId: UUIDS.company,
    fence: 1,
    attempt: 1,
  };
}

describe('ticket delivery with the mock helpdesk', () => {
  it('creates the ticket and reports its reference once', async () => {
    const db = fakeDb({
      begin: () => ticketInstruction('ticket.create'),
      mock_ticket_create: () => ({ externalRef: 'MOCK-ABCDEF0123' }),
    });
    claimOnce(db, claimed('ticket.create'));
    const summary = await runTask(makeDeps({ db }), 'tick');
    expect(summary).toMatchObject({ ok: true, claimed: 1, delivered: 1, unknown: 0 });
    expect(db.callsTo('mock_ticket_create')).toHaveLength(1);
    expect(completions(db)).toEqual([{ outcome: 'delivered', result: { externalRef: 'MOCK-ABCDEF0123' } }]);
    // The lease carries the fencing token the claim handed out.
    expect(db.callsTo('begin')[0]?.slice(0, 2)).toEqual([UUIDS.event, 1]);
    expect(db.callsTo('complete')[0]?.slice(0, 2)).toEqual([UUIDS.event, 1]);
  });

  it('reports unknown, never retry, when the answer is lost after the send started', async () => {
    const db = fakeDb({
      begin: () => ticketInstruction('ticket.create'),
      mock_ticket_create: () => ({ externalRef: 'MOCK-ABCDEF0123' }),
      complete: () => ({ applied: true, state: 'unknown' }),
    });
    claimOnce(db, claimed('ticket.create'));
    const deps = makeDeps({
      db,
      config: localConfig({ WORKER_JOB_TIMEOUT_MS: '60' }),
      mockFaults: scriptedMockFaults({ 'ACME-000123': ['timeout_after_send'] }),
    });
    const summary = await runTask(deps, 'tick');
    expect(summary).toMatchObject({ claimed: 1, delivered: 0, retried: 0, unknown: 1 });
    expect(db.callsTo('mock_ticket_create')).toHaveLength(1);
    expect(completions(db)).toEqual([{ outcome: 'unknown', result: { errorCode: 'timeout' } }]);
  });

  it('reports retry when the helpdesk certainly received nothing', async () => {
    const db = fakeDb({ begin: () => ticketInstruction('ticket.create'), complete: () => ({ applied: true, state: 'pending' }) });
    claimOnce(db, claimed('ticket.create'));
    const deps = makeDeps({ db, mockFaults: scriptedMockFaults({ 'ACME-000123': ['fail_before_send'] }) });
    const summary = await runTask(deps, 'tick');
    expect(summary).toMatchObject({ retried: 1, unknown: 0 });
    expect(db.callsTo('mock_ticket_create')).toHaveLength(0);
    expect(completions(db)).toEqual([{ outcome: 'retry', result: { errorCode: 'mock_fail_before_send' } }]);
  });

  it('looks a later attempt up by reference and links the existing ticket instead of creating another', async () => {
    const db = fakeDb({
      begin: () => ticketInstruction('ticket.create', { attempt: 2 }),
      mock_ticket_lookup: () => ({ found: true, count: 1, externalRef: 'MOCK-EXISTING01' }),
    });
    claimOnce(db, claimed('ticket.create', { attempt: 2, fence: 2 }));
    await runTask(makeDeps({ db }), 'tick');
    expect(db.callsTo('mock_ticket_create')).toHaveLength(0);
    expect(completions(db)).toEqual([{ outcome: 'delivered', result: { externalRef: 'MOCK-EXISTING01' } }]);
  });

  it('never replaces the mapped adapter with another one', async () => {
    const db = fakeDb({ begin: () => ticketInstruction('ticket.create', { adapter: 'connectwise' }) });
    claimOnce(db, claimed('ticket.create'));
    await runTask(makeDeps({ db }), 'tick');
    expect(db.callsTo('mock_ticket_create')).toHaveLength(0);
    expect(completions(db)).toEqual([{ outcome: 'retry', result: { errorCode: 'outbound_disabled' } }]);
  });
});

describe('invitation email', () => {
  it('stores only the digest and mails a link with the token in the fragment', async () => {
    const db = fakeDb({ begin: () => invitationInstruction() });
    claimOnce(db, claimed('invitation.send'));
    const mailer = fakeMailer();
    const log = captureLog();
    await runTask(makeDeps({ db, mailer, logger: log.logger }), 'tick');

    const digest = (db.callsTo('begin')[0]?.[2] as { tokenDigest: string }).tokenDigest;
    expect(digest).toMatch(/^[0-9a-f]{64}$/);
    expect(mailer.sent).toHaveLength(1);
    const match = /https:\/\/localhost:8443\/invite#([A-Za-z0-9_-]{32,128})(?![A-Za-z0-9_=-])/.exec(mailer.sent[0]?.text ?? '');
    expect(match).not.toBeNull();
    const token = match?.[1] ?? '';
    expect(createHash('sha256').update(token, 'utf8').digest('hex')).toBe(digest);
    expect(log.lines.join('\n')).not.toContain(token);
    expect(completions(db)).toEqual([{ outcome: 'delivered', result: {} }]);
  });

  it('reports unknown when the SMTP conversation broke after hand-over', async () => {
    const db = fakeDb({ begin: () => invitationInstruction(), complete: () => ({ applied: true, state: 'pending' }) });
    claimOnce(db, claimed('invitation.send'));
    const mailer = fakeMailer();
    mailer.failNext('nia.newstarter@client.example', 'uncertain');
    await runTask(makeDeps({ db, mailer }), 'tick');
    expect(completions(db)).toEqual([{ outcome: 'unknown', result: { errorCode: 'smtp_uncertain' } }]);
  });

  it('calls a fan-out that ran out of time after a message left unknown, not retry', async () => {
    const controller = new AbortController();
    const mailer = fakeMailer();
    const base = { from: 'portal@ictechnology.example', subject: 's', text: 't', html: 'h' };
    const first = { ...base, to: 'a@client.example', messageId: '<portal.a@ictechnology.example>' };
    const second = { ...base, to: 'b@client.example', messageId: '<portal.b@ictechnology.example>' };
    const aborting = { send: async (m: typeof first) => { const r = await mailer.send(m); controller.abort(); return r; } };
    const result = await sendAll(aborting, [first, second], controller.signal);
    expect(result).toMatchObject({ sent: 1, outcome: 'unknown', errorCode: 'timeout' });
  });
});

describe('run bookkeeping', () => {
  it('reports capabilities, runs the minute sweep and records each stretch', async () => {
    const db = fakeDb();
    await runTask(makeDeps({ db, logger: silent }), 'tick');
    const order = db.calls.map((c) => c.fn);
    expect(order[0]).toBe('capabilities_report');
    expect(db.callsTo('capabilities_report')[0]?.[0]).toMatchObject({ outboundMode: 'mock', adapters: ['mock'], secretRefs: [] });
    expect(db.callsTo('sweep')).toEqual([['minute']]);
    expect(db.callsTo('run_start').map((a) => a[0])).toEqual(['delivery', 'sweep', 'seal']);
  });
});

describe('worker HTTP entry', () => {
  const secret = ['synthetic', 'shared', 'secret', 'for', 'unit', 'tests', 'only'].join('-');
  const summary = { task: 'tick', ok: true } as unknown as RunSummary;
  const options = { sharedSecret: secret, logger: silent, run: async () => summary };
  const post = (auth: string | null, body = '{"task":"tick"}') =>
    new Request('https://worker.invalid/', { method: 'POST', body, headers: auth === null ? {} : { Authorization: auth } });

  it('accepts POST only', async () => {
    expect((await handleWorkerRequest(new Request('https://worker.invalid/'), options)).status).toBe(405);
  });

  it('refuses a missing or wrong secret the same way', async () => {
    expect((await handleWorkerRequest(post(null), options)).status).toBe(401);
    expect((await handleWorkerRequest(post(`Bearer ${secret}x`), options)).status).toBe(401);
  });

  it('runs a known task for the right secret', async () => {
    const response = await handleWorkerRequest(post(`Bearer ${secret}`), options);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(summary);
    expect((await handleWorkerRequest(post(`Bearer ${secret}`, '{"task":"other"}'), options)).status).toBe(400);
  });
});

describe('local runner settings', () => {
  const password = ['local', 'only', 'synthetic'].join('-');

  it('builds the portal_worker login from the generated local password', () => {
    const settings = localWorkerSettings({ PORTAL_ENV: 'local', PORTAL_PUBLIC_URL: 'https://localhost:8443', LOCAL_WORKER_DB_PASSWORD: password });
    const url = new URL(settings.WORKER_DATABASE_URL ?? '');
    expect([url.username, url.hostname, url.port]).toEqual(['portal_worker', '127.0.0.1', '54322']);
    expect(settings.SMTP_URL).toBe('smtp://127.0.0.1:54325');
    expect(parseWorkerConfig(settings).config.outboundMode).toBe('mock');
  });

  it('keeps an explicit connection string', () => {
    const explicit = 'postgresql://portal_worker:other@127.0.0.1:5432/postgres';
    expect(localWorkerSettings({ WORKER_DATABASE_URL: explicit, LOCAL_WORKER_DB_PASSWORD: password }).WORKER_DATABASE_URL).toBe(explicit);
  });
});
