// Sending email through Microsoft 365 with Microsoft Graph, as one mailbox (for example
// portal@ictechnology.com.au), using an app registration's client credentials. Exchange
// limits the app to that mailbox; see docs/OPERATIONS.md.
//
// Errors carry a short code only: never a token, the secret, or Microsoft's response body.

export interface GraphSettings {
  tenantId: string;
  clientId: string;
  clientSecret: string;
}

export interface GraphMessage {
  to: string;
  cc?: string;
  replyTo?: string;
  subject: string;
  html: string;
}

export class MailError extends Error {
  readonly code: string;
  constructor(code: string) {
    super(code);
    this.name = 'MailError';
    this.code = code;
  }
}

type Fetch = typeof fetch;

const LOGIN = 'https://login.microsoftonline.com';
const GRAPH = 'https://graph.microsoft.com/v1.0';
const TIMEOUT_MS = 10_000;
/** A token is renewed this long before Microsoft says it expires. */
const EARLY_MS = 5 * 60_000;

const recipients = (address: string | undefined) => (address ? [{ emailAddress: { address } }] : []);

export function createGraphSender(settings: GraphSettings, fetchImpl: Fetch = fetch, now: () => number = Date.now) {
  let token: { value: string; until: number } | null = null;

  async function accessToken(): Promise<string> {
    if (token && token.until > now()) return token.value;
    const body = new URLSearchParams({
      client_id: settings.clientId,
      client_secret: settings.clientSecret,
      scope: 'https://graph.microsoft.com/.default',
      grant_type: 'client_credentials',
    });
    let response: Response;
    try {
      response = await fetchImpl(`${LOGIN}/${encodeURIComponent(settings.tenantId)}/oauth2/v2.0/token`, {
        method: 'POST', body, headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch {
      throw new MailError('graph_token_unreachable');
    }
    if (!response.ok) throw new MailError(`graph_token_${response.status}`);
    const parsed = (await response.json().catch(() => ({}))) as { access_token?: string; expires_in?: number };
    if (typeof parsed.access_token !== 'string' || !parsed.access_token) throw new MailError('graph_token_invalid');
    const lifetime = (typeof parsed.expires_in === 'number' ? parsed.expires_in : 3600) * 1000;
    token = { value: parsed.access_token, until: now() + Math.max(lifetime - EARLY_MS, 60_000) };
    return token.value;
  }

  async function post(from: string, payload: string): Promise<Response> {
    try {
      return await fetchImpl(`${GRAPH}/users/${encodeURIComponent(from)}/sendMail`, {
        method: 'POST', body: payload,
        headers: { Authorization: `Bearer ${await accessToken()}`, 'Content-Type': 'application/json' },
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch (error) {
      if (error instanceof MailError) throw error;
      throw new MailError('graph_unreachable');
    }
  }

  return {
    async send(from: string, message: GraphMessage): Promise<void> {
      const payload = JSON.stringify({
        message: {
          subject: message.subject,
          body: { contentType: 'HTML', content: message.html },
          toRecipients: recipients(message.to),
          ccRecipients: recipients(message.cc),
          replyTo: recipients(message.replyTo),
        },
        // The portal keeps its own record; copies in Sent Items would only grow the mailbox.
        saveToSentItems: false,
      });
      let response = await post(from, payload);
      if (response.status === 401) {
        // The token may have been revoked early: fetch a fresh one once.
        token = null;
        response = await post(from, payload);
      } else if (response.status === 429 || response.status === 503) {
        // Microsoft asked us to slow down. Wait briefly (people are waiting for a code) and try once more.
        const wait = Math.min(Number(response.headers.get('Retry-After')) || 1, 3) * 1000;
        await new Promise((resolve) => setTimeout(resolve, wait));
        response = await post(from, payload);
      }
      if (response.status !== 202 && !response.ok) throw new MailError(`graph_send_${response.status}`);
    },
  };
}
