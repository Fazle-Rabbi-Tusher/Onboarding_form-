// Client for a ClamAV scanning service operated by IC Technology.
//
// UNVERIFIED CONTRACT. No such service exists in this repository and this client has only
// been run against a fake in the test suite. It describes the smallest interface the worker
// needs from a self-hosted scanner (for example clamd behind a thin HTTPS front end):
//
//   POST {CLAMAV_SCAN_URL}
//   Content-Type: application/octet-stream
//   Authorization: Bearer <PORTAL_SECRET_CLAMAV>      (sent only when that secret is set)
//   body: the file's bytes
//   200 {"status":"clean"} or 200 {"status":"infected"}
//
// Anything else (another status, another body, a timeout, a redirect) is "no verdict": the
// file stays in quarantine and the scan is tried again later. The service must be one that
// IC Technology runs and controls. Employee documents are never sent to a public scanning
// service; configuration refuses the well-known ones by host name.
import { bytesBody, discardBody, readJson, type FetchLike } from '../net.ts';
import { isRecord } from '../worker-api.ts';

export type ScanVerdict = 'clean' | 'infected';

/** Name of the optional credential reference for the scanning service. */
export const CLAMAV_SECRET_REF = 'CLAMAV';

export async function clamavScan(
  options: { readonly fetch: FetchLike; readonly url: string; readonly token: string | null },
  bytes: Uint8Array,
  signal: AbortSignal,
): Promise<ScanVerdict | null> {
  const headers: Record<string, string> = { 'Content-Type': 'application/octet-stream', Accept: 'application/json' };
  if (options.token !== null) headers.Authorization = `Bearer ${options.token}`;
  let response: Response;
  try {
    response = await options.fetch(options.url, { method: 'POST', headers, body: bytesBody(bytes), redirect: 'manual', signal });
  } catch {
    return null;
  }
  if (response.status !== 200) {
    await discardBody(response);
    return null;
  }
  const json = await readJson(response, 4096);
  if (!isRecord(json)) return null;
  return json.status === 'clean' || json.status === 'infected' ? json.status : null;
}
