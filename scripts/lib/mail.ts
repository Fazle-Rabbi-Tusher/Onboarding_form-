// Reads the local mail catcher (Mailpit). Used by the local helpers and the automated suites.

interface Summary {
  ID: string;
  Created: string;
  Subject: string;
  To?: Array<{ Address: string }>;
}

export interface LocalMail {
  id: string;
  to: string;
  subject: string;
  text: string;
  html: string;
  cc: string[];
  replyTo: string[];
  created: Date;
}

async function summaries(mailUrl: string, path: string): Promise<Summary[]> {
  const response = await fetch(`${mailUrl}${path}`);
  if (!response.ok) throw new Error('The local mail catcher is not reachable.');
  const body = (await response.json()) as { messages?: Summary[] };
  return body.messages ?? [];
}

async function full(mailUrl: string, summary: Summary): Promise<LocalMail | null> {
  const response = await fetch(`${mailUrl}/api/v1/message/${summary.ID}`);
  if (!response.ok) return null;
  const body = (await response.json()) as { Text?: string; HTML?: string; Cc?: Array<{ Address: string }>; ReplyTo?: Array<{ Address: string }> };
  return {
    id: summary.ID,
    to: (summary.To ?? []).map((item) => item.Address).join(', '),
    subject: summary.Subject,
    text: (body.Text ?? '').replace(/\r\n/g, '\n'),
    html: body.HTML ?? '',
    cc: (body.Cc ?? []).map((item) => item.Address),
    replyTo: (body.ReplyTo ?? []).map((item) => item.Address),
    created: new Date(summary.Created),
  };
}

/** Messages to one address, newest first, optionally only those received after `since`. */
export async function mailFor(mailUrl: string, address: string, since = 0): Promise<LocalMail[]> {
  const out: LocalMail[] = [];
  for (const summary of await summaries(mailUrl, `/api/v1/search?query=${encodeURIComponent(`to:${address}`)}`)) {
    if (new Date(summary.Created).getTime() < since - 250) continue;
    const mail = await full(mailUrl, summary);
    if (mail) out.push(mail);
  }
  return out.sort((a, b) => b.created.getTime() - a.created.getTime());
}

/** The newest messages of all. */
export async function recentMail(mailUrl: string, limit: number): Promise<LocalMail[]> {
  const out: LocalMail[] = [];
  for (const summary of await summaries(mailUrl, `/api/v1/messages?limit=${limit}`)) {
    const mail = await full(mailUrl, summary);
    if (mail) out.push(mail);
  }
  return out;
}

/** Waits for the newest six-digit sign-in code sent to an address. */
export async function latestCode(mailUrl: string, address: string, since: number, timeoutMs = 15_000): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    for (const mail of await mailFor(mailUrl, address, since)) {
      const match = /sign-in code/i.test(mail.subject) ? /\b(\d{6})\b/.exec(mail.text) : null;
      if (match?.[1]) return match[1];
    }
    if (Date.now() > deadline) throw new Error('No sign-in code arrived in the local mail catcher.');
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
}

/** Waits for a message to an address whose subject matches. */
export async function waitForMail(mailUrl: string, address: string, subject: RegExp, since: number, timeoutMs = 15_000): Promise<LocalMail> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const found = (await mailFor(mailUrl, address, since)).find((mail) => subject.test(mail.subject));
    if (found) return found;
    if (Date.now() > deadline) throw new Error('The expected message did not arrive in the local mail catcher.');
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
}
