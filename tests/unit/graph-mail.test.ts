import { describe, expect, it } from 'vitest';
import { createGraphSender, MailError } from '../../netlify/gateway/graph-mail.ts';

const SETTINGS = { tenantId: 'tenant-id', clientId: 'client-id', clientSecret: 'client-secret-value' };
const MESSAGE = { to: 'helpdesk@ictechnology.com.au', cc: 'pat@acacia.example', replyTo: 'pat@acacia.example', subject: 'New starter', html: '<p>Hi</p>' };

interface Call { url: string; init: RequestInit }

/** A stand-in for Microsoft: answers token requests, then the given sendMail statuses in turn. */
function fakeMicrosoft(sendStatuses: number[], tokenStatus = 200) {
  const calls: Call[] = [];
  let tokens = 0;
  const impl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, init: init ?? {} });
    if (url.includes('/oauth2/v2.0/token')) {
      tokens += 1;
      return new Response(JSON.stringify({ access_token: `token-${tokens}`, expires_in: 3599 }), { status: tokenStatus });
    }
    const status = sendStatuses.shift() ?? 202;
    return new Response(status === 202 ? null : '{"error":{"code":"ErrorAccessDenied","message":"secret details"}}', { status, headers: { 'Retry-After': '0' } });
  }) as typeof fetch;
  return { impl, calls, tokens: () => tokens };
}

describe('sending through Microsoft Graph', () => {
  it('sends as the portal mailbox with the right recipients', async () => {
    const ms = fakeMicrosoft([202]);
    await createGraphSender(SETTINGS, { fetch: ms.impl }).send('portal@ictechnology.com.au', MESSAGE);
    const [token, send] = ms.calls;
    expect(token?.url).toBe('https://login.microsoftonline.com/tenant-id/oauth2/v2.0/token');
    const form = new URLSearchParams(String(token?.init.body));
    expect(form.get('grant_type')).toBe('client_credentials');
    expect(form.get('scope')).toBe('https://graph.microsoft.com/.default');
    expect(send?.url).toBe('https://graph.microsoft.com/v1.0/users/portal%40ictechnology.com.au/sendMail');
    expect(new Headers(send?.init.headers).get('authorization')).toBe('Bearer token-1');
    const body = JSON.parse(String(send?.init.body));
    expect(body.saveToSentItems).toBe(false);
    expect(body.message.body).toEqual({ contentType: 'HTML', content: '<p>Hi</p>' });
    expect(body.message.toRecipients).toEqual([{ emailAddress: { address: 'helpdesk@ictechnology.com.au' } }]);
    expect(body.message.ccRecipients).toEqual([{ emailAddress: { address: 'pat@acacia.example' } }]);
    expect(body.message.replyTo).toEqual([{ emailAddress: { address: 'pat@acacia.example' } }]);
  });

  it('reuses its token until shortly before it expires', async () => {
    let clock = 0;
    const ms = fakeMicrosoft([202, 202, 202]);
    const sender = createGraphSender(SETTINGS, { fetch: ms.impl, now: () => clock });
    await sender.send('portal@ictechnology.com.au', MESSAGE);
    clock = 30 * 60_000;
    await sender.send('portal@ictechnology.com.au', MESSAGE);
    expect(ms.tokens()).toBe(1);
    clock = 56 * 60_000;
    await sender.send('portal@ictechnology.com.au', MESSAGE);
    expect(ms.tokens()).toBe(2);
  });

  it('gets a fresh token once when Microsoft refuses the old one', async () => {
    const ms = fakeMicrosoft([401, 202]);
    await createGraphSender(SETTINGS, { fetch: ms.impl }).send('portal@ictechnology.com.au', MESSAGE);
    expect(ms.tokens()).toBe(2);
  });

  it('tries once more when asked to slow down', async () => {
    const ms = fakeMicrosoft([429, 202]);
    await createGraphSender(SETTINGS, { fetch: ms.impl }).send('portal@ictechnology.com.au', MESSAGE);
    expect(ms.calls.filter((c) => c.url.endsWith('/sendMail'))).toHaveLength(2);
  });

  it('fails with a short code and never repeats Microsoft\'s answer or the secret', async () => {
    const denied = createGraphSender(SETTINGS, { fetch: fakeMicrosoft([403]).impl });
    const error = await denied.send('portal@ictechnology.com.au', MESSAGE).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(MailError);
    expect((error as MailError).code).toBe('graph_send_403');
    expect((error as MailError).message).not.toContain('secret');

    const badSecret = createGraphSender(SETTINGS, { fetch: fakeMicrosoft([], 401).impl });
    await expect(badSecret.send('portal@ictechnology.com.au', MESSAGE)).rejects.toMatchObject({ code: 'graph_token_401' });

    const offline = createGraphSender(SETTINGS, { fetch: (async () => { throw new TypeError('fetch failed'); }) as typeof fetch });
    await expect(offline.send('portal@ictechnology.com.au', MESSAGE)).rejects.toMatchObject({ code: 'graph_token_unreachable' });
  });

  it('keeps the whole send inside its time budget', async () => {
    // No time for a throttling retry: fail at once instead of overrunning.
    const throttled = fakeMicrosoft([429, 202]);
    await expect(createGraphSender(SETTINGS, { fetch: throttled.impl, budgetMs: 500 }).send('portal@ictechnology.com.au', MESSAGE))
      .rejects.toMatchObject({ code: 'graph_send_429' });
    expect(throttled.calls.filter((c) => c.url.endsWith('/sendMail'))).toHaveLength(1);

    // Microsoft never answers: the send is cut off at the budget.
    const hanging = (async (input: string | URL | Request, init?: RequestInit) => {
      if (String(input).includes('/oauth2/')) return new Response(JSON.stringify({ access_token: 't', expires_in: 3599 }));
      return new Promise<Response>((_, reject) => init?.signal?.addEventListener('abort', () => reject(init.signal?.reason)));
    }) as typeof fetch;
    const started = Date.now();
    await expect(createGraphSender(SETTINGS, { fetch: hanging, budgetMs: 300 }).send('portal@ictechnology.com.au', MESSAGE))
      .rejects.toMatchObject({ code: 'graph_timeout' });
    expect(Date.now() - started).toBeLessThan(2_000);
  });
});
