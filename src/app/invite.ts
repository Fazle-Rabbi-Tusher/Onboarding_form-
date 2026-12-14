// An invitation link carries its token after the '#', so it is never sent to the server by
// simply opening the link, never appears in server logs and is not consumed by a link
// preview. The token is held in memory until the person explicitly accepts while signed in.
let token: string | null = null;

const SHAPE = /^[A-Za-z0-9_-]{32,128}$/;

/** Reads a token from the address bar, if any, and removes it from the visible URL. */
export function captureInvitation(): void {
  if (window.location.pathname !== '/invite') return;
  const candidate = window.location.hash.replace(/^#/, '');
  if (SHAPE.test(candidate)) token = candidate;
  window.history.replaceState(null, '', '/');
}

export function pendingInvitation(): string | null {
  return token;
}

export function setInvitation(value: string): boolean {
  const cleaned = value.trim().replace(/^.*#/, '');
  if (!SHAPE.test(cleaned)) return false;
  token = cleaned;
  return true;
}

export function clearInvitation(): void {
  token = null;
}
