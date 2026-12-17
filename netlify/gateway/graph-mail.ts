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

export interface GraphOptions {
  fetch?: Fetch;
  /** Clock for the token cache (tests replace it). */
  now?: () => number;
  /** The most one send may take, token and retry included. */
  budgetMs?: number;
}

const LOGIN = 'https://login.microsoftonline.com';
const GRAPH = 'https://graph.microsoft.com/v1.0';
/**
 * One send, retry included, must finish well inside the hosting platform's function time limit,
 * or the function is stopped mid-send: the person gets an error and the request's email status
 * is never recorded, even if Microsoft accepted the email.
 */
const SEND_BUDGET_MS = 8_000;
/** A retry is only worth starting with at least this much of the budget left. */
const MIN_ATTEMPT_MS = 2_000;
/** A token is renewed this long before Microsoft says it expires. */
const EARLY_MS = 5 * 60_000;

const recipients = (address: string | undefined) => (address ? [{ emailAddress: { address } }] : []);

/** Let go of a response's body we will not read, so its connection is freed. */
const discard = async (response: Response): Promise<void> => {
  await response.body?.cancel().catch(() => undefined);
};

const timedOut = (error: unknown): boolean => error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError');

export function createGraphSender(settings: GraphSettings, options: GraphOptions = {}) {
  const fetchImpl = options.fetch ?? fetch;
  const now = options.now ?? Date.now;
  const budgetMs = options.budgetMs ?? SEND_BUDGET_MS;
  let token: { value: string; until: number } | null = null;

  /** Time left before `deadline`, on the real clock (timeouts run on it). */
  const left = (deadline: number): number => deadline - Date.now();

  async function accessToken(deadline: number): Promise<string> {
    if (token && token.until > now()) return token.value;
    if (left(deadline) <= 0) throw new MailError('graph_timeout');
    const body = new URLSearchParams({
      client_id: settings.clientId,
      client_secret: settings.clientSecret,
      scope: 'https://graph.microsoft.com/.default',
      grant_type: 'client_credentials',
    });
    let response: Response;
    try {
      response = await fetchImpl(`${LOGIN}/${encodeURIComponent(settings.tenantId)}/oauth2/v2.0/token`, {
        method: 'POST', body, headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, signal: AbortSignal.timeout(left(deadline)),
      });
    } catch (error) {
      throw new MailError(timedOut(error) ? 'graph_timeout' : 'graph_token_unreachable');
    }
    if (!response.ok) {
      await discard(response);
      throw new MailError(`graph_token_${response.status}`);
    }
    const parsed = (await response.json().catch(() => ({}))) as { access_token?: string; expires_in?: number };
    if (typeof parsed.access_token !== 'string' || !parsed.access_token) throw new MailError('graph_token_invalid');
    const lifetime = (typeof parsed.expires_in === 'number' ? parsed.expires_in : 3600) * 1000;
    token = { value: parsed.access_token, until: now() + Math.max(lifetime - EARLY_MS, 60_000) };
    return token.value;
  }

  async function post(from: string, payload: string, deadline: number): Promise<Response> {
    const bearer = await accessToken(deadline);
    if (left(deadline) <= 0) throw new MailError('graph_timeout');
    try {
      return await fetchImpl(`${GRAPH}/users/${encodeURIComponent(from)}/sendMail`, {
        method: 'POST', body: payload,
        headers: { Authorization: `Bearer ${bearer}`, 'Content-Type': 'application/json' },
        signal: AbortSignal.timeout(left(deadline)),
      });
    } catch (error) {
      throw new MailError(timedOut(error) ? 'graph_timeout' : 'graph_unreachable');
    }
  }

  return {
    async send(from: string, message: GraphMessage): Promise<void> {
      const deadline = Date.now() + budgetMs;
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
      let response = await post(from, payload, deadline);
      if (response.status === 401 && left(deadline) >= MIN_ATTEMPT_MS) {
        // The token may have been revoked early: fetch a fresh one once.
        await discard(response);
        token = null;
        response = await post(from, payload, deadline);
      } else if (response.status === 429 || response.status === 503) {
        // Microsoft asked us to slow down. Wait briefly (people are waiting for a code) and try
        // once more, but only if that still fits in the time this send has.
        const wait = Math.min(Number(response.headers.get('Retry-After')) || 1, 3) * 1000;
        if (left(deadline) - wait >= MIN_ATTEMPT_MS) {
          await discard(response);
          await new Promise((resolve) => setTimeout(resolve, wait));
          response = await post(from, payload, deadline);
        }
      }
      await discard(response);
      if (!response.ok) throw new MailError(`graph_send_${response.status}`);
    },
  };
}
