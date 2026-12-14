// Reads the local mail catcher (Mailpit). Used by the local helpers and the automated suites.

interface Summary {
  ID: string;
  Created: string;
  Subject: string;
}

async function search(mailUrl: string, address: string): Promise<Summary[]> {
  const response = await fetch(`${mailUrl}/api/v1/search?query=${encodeURIComponent(`to:${address}`)}`);
  if (!response.ok) throw new Error('The local mail catcher is not reachable.');
  const body = (await response.json()) as { messages?: Summary[] };
  return body.messages ?? [];
}

export interface LocalMail {
  subject: string;
  text: string;
  created: Date;
}

/** Messages to one address, newest first, optionally only those received after `since`. */
export async function mailFor(mailUrl: string, address: string, since = 0): Promise<LocalMail[]> {
  const out: LocalMail[] = [];
  for (const summary of await search(mailUrl, address)) {
    const created = new Date(summary.Created);
    if (created.getTime() < since - 250) continue;
    const response = await fetch(`${mailUrl}/api/v1/message/${summary.ID}`);
    if (!response.ok) continue;
    const full = (await response.json()) as { Text?: string };
    out.push({ subject: summary.Subject, text: full.Text ?? '', created });
  }
  return out.sort((a, b) => b.created.getTime() - a.created.getTime());
}

/** Waits for the newest six-digit sign-in code sent to an address. */
export async function latestCode(mailUrl: string, address: string, since: number, timeoutMs = 15_000): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    for (const mail of await mailFor(mailUrl, address, since)) {
      const match = /\b(\d{6})\b/.exec(mail.text);
      if (match?.[1]) return match[1];
    }
    if (Date.now() > deadline) throw new Error('No sign-in code arrived in the local mail catcher.');
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
}

/** Waits for a message whose text matches, and returns the first capture group. */
export async function waitForMail(mailUrl: string, address: string, pattern: RegExp, since: number, timeoutMs = 15_000): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    for (const mail of await mailFor(mailUrl, address, since)) {
      const match = pattern.exec(mail.text);
      if (match) return match[1] ?? match[0];
    }
    if (Date.now() > deadline) throw new Error('The expected message did not arrive in the local mail catcher.');
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
}

/**
 * The local identity service sends at most one code to an address every few seconds. Helpers
 * that ask for codes in quick succession wait for that window instead of reading a stale code.
 */
const lastSend = new Map<string, number>();
export async function awaitSendWindow(address: string, windowMs = 5_300): Promise<number> {
  const previous = lastSend.get(address) ?? 0;
  const wait = previous + windowMs - Date.now();
  if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
  const now = Date.now();
  lastSend.set(address, now);
  return now;
}
