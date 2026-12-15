// Microsoft Graph, read-only: how many licences a tenant holds and how many are in use.
//
//   token   POST https://login.microsoftonline.com/{tenant}/oauth2/v2.0/token
//           (client credentials, scope https://graph.microsoft.com/.default)
//   read    GET  https://graph.microsoft.com/v1.0/subscribedSkus
//           (application permission LicenseAssignment.Read.All; no write permission is used
//           or needed), following @odata.nextLink
//
// NOT RUN AGAINST A REAL TENANT. The live path is off unless outbound is `live` and
// GRAPH_SYNC_ENABLED is true. In mock mode the same reader is fed recorded answers from an
// injected fixture provider and makes no network call.
//
// The reader reports a snapshot only when it is whole and provably from the right tenant:
// every page parsed, every row carrying the tenant id the company has on record. Anything
// less is a failure, so the database keeps the last verified counts. A missing or odd
// number is passed on as "no value", never as zero.
import { WorkerError, isAbort, safeErrorCode } from '../errors.ts';
import { readBytes, type FetchLike } from '../net.ts';
import { parseSecretFields } from '../secrets.ts';
import { type GraphFixtureProvider } from '../types.ts';
import { isRecord } from '../worker-api.ts';

export const GRAPH_ORIGIN = 'https://graph.microsoft.com';
export const GRAPH_SKUS_PATH = '/v1.0/subscribedSkus';
const LOGIN_ORIGIN = 'https://login.microsoftonline.com';
const GRAPH_SCOPE = 'https://graph.microsoft.com/.default';
const MAX_PAGES = 20;
const MAX_PAGE_BYTES = 2_097_152;
const MAX_ITEMS = 500;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PAGE_NAME = /^[A-Za-z0-9_-]{1,64}$/;

export interface GraphPage {
  readonly status: number;
  readonly body: string;
}

/** Where pages come from: the network, or recorded fixtures. */
export interface GraphPageSource {
  /** `next` is null for the first page, otherwise the validated @odata.nextLink. */
  page(next: string | null, signal: AbortSignal): Promise<GraphPage>;
}

export interface LicenceItem {
  readonly skuId: string;
  readonly appliesTo: string | null;
  readonly capabilityStatus: string | null;
  /** prepaidUnits.enabled: licences that can be assigned. Null when absent or not a count. */
  readonly enabled: number | null;
  /** consumedUnits: licences assigned. Null when absent or not a count. */
  readonly consumed: number | null;
}

export interface LicenceSnapshot {
  readonly sequence: number;
  readonly fetchedAt: string;
  readonly tenantId: string;
  readonly complete: true;
  readonly items: readonly LicenceItem[];
}

export type LicenceRead =
  | { readonly ok: true; readonly snapshot: LicenceSnapshot; readonly pages: number }
  /** `permanent` is set when trying again cannot help (the tenant is the wrong one). */
  | { readonly ok: false; readonly errorCode: string; readonly permanent: boolean; readonly pages: number };

function unitCount(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= 9_999_999 ? value : null;
}

function shortText(value: unknown): string | null {
  return typeof value === 'string' && /^[A-Za-z]{1,40}$/.test(value) ? value : null;
}

/** Accepts a continuation link only when it points back at the same Graph collection. */
export function validNextLink(link: unknown): string | null {
  if (typeof link !== 'string' || link.length > 4000) return null;
  let url: URL;
  try {
    url = new URL(link);
  } catch {
    return null;
  }
  if (url.origin !== GRAPH_ORIGIN || url.pathname !== GRAPH_SKUS_PATH || url.username !== '' || url.password !== '') return null;
  return url.toString();
}

function statusCode(status: number): string {
  if (status === 401 || status === 403) return 'graph_auth';
  if (status === 429) return 'graph_throttled';
  return `graph_http_${status >= 100 && status < 600 ? status : 'status'}`;
}

/**
 * Reads every page and builds the snapshot for the linked SKUs.
 *   tenant mismatch            failure `tenant_mismatch` (permanent)
 *   truncated or malformed     failure `graph_partial`
 *   HTTP error, bad link, etc  failure with a `graph_*` code
 */
export async function readSubscribedSkus(
  source: GraphPageSource,
  expected: { readonly tenantId: string; readonly skuIds: readonly string[]; readonly sequence: number; readonly now: number },
  signal: AbortSignal,
): Promise<LicenceRead> {
  const tenant = expected.tenantId.toLowerCase();
  const wanted = new Set(expected.skuIds.map((id) => id.toLowerCase()));
  const items: LicenceItem[] = [];
  const seen = new Set<string>();
  let next: string | null = null;
  let pages = 0;
  let rows = 0;
  const fail = (errorCode: string, permanent = false): LicenceRead => ({ ok: false, errorCode, permanent, pages });

  for (;;) {
    if (pages >= MAX_PAGES) return fail('graph_too_many_pages');
    let page: GraphPage;
    try {
      page = await source.page(next, signal);
    } catch (error) {
      return fail(error instanceof WorkerError ? error.code : isAbort(error) ? 'timeout' : `graph_${safeErrorCode(error)}`.slice(0, 60));
    }
    pages += 1;
    if (page.status !== 200) return fail(statusCode(page.status));

    let json: unknown;
    try {
      json = JSON.parse(page.body);
    } catch {
      // A page that does not parse was cut short. Part of a list is not a list.
      return fail('graph_partial');
    }
    if (!isRecord(json) || !Array.isArray(json.value)) return fail('graph_partial');

    for (const row of json.value) {
      if (!isRecord(row) || typeof row.skuId !== 'string' || !UUID.test(row.skuId)) return fail('graph_partial');
      // accountId is the tenant the SKU belongs to. Every row must be the company's tenant.
      if (typeof row.accountId !== 'string' || !UUID.test(row.accountId)) return fail('graph_tenant_unverified');
      if (row.accountId.toLowerCase() !== tenant) return fail('tenant_mismatch', true);
      rows += 1;
      const skuId = row.skuId.toLowerCase();
      if (!wanted.has(skuId)) continue;
      if (items.length >= MAX_ITEMS) return fail('graph_too_many_items');
      items.push({
        skuId,
        appliesTo: shortText(row.appliesTo),
        capabilityStatus: shortText(row.capabilityStatus),
        enabled: isRecord(row.prepaidUnits) ? unitCount(row.prepaidUnits.enabled) : null,
        consumed: unitCount(row.consumedUnits),
      });
    }

    const link = json['@odata.nextLink'];
    if (link === undefined || link === null) break;
    const valid = validNextLink(link);
    if (valid === null || seen.has(valid)) return fail('graph_bad_link');
    seen.add(valid);
    next = valid;
  }

  // With no row at all there is nothing that proves which tenant answered.
  if (rows === 0) return fail('graph_tenant_unverified');
  return {
    ok: true,
    pages,
    snapshot: { sequence: expected.sequence, fetchedAt: new Date(expected.now).toISOString(), tenantId: tenant, complete: true, items },
  };
}

// ---------------------------------------------------------------------------
// Live source
// ---------------------------------------------------------------------------
export interface GraphCredentials {
  readonly clientId: string;
  readonly clientSecret: string;
}

/**
 * The credential behind a stock source's `secretRef`: one JSON object
 * {"clientId","clientSecret"} held in PORTAL_SECRET_<REF>.
 */
export function parseGraphCredentials(secret: string): GraphCredentials | null {
  const fields = parseSecretFields(secret, ['clientId', 'clientSecret'] as const);
  if (fields === null || !UUID.test(fields.clientId)) return null;
  return fields;
}

export function tokenUrl(tenantId: string): string {
  return `${LOGIN_ORIGIN}/${tenantId}/oauth2/v2.0/token`;
}

async function bodyText(response: Response): Promise<string> {
  const bytes = await readBytes(response, MAX_PAGE_BYTES);
  // Too large to be a licence list: treated like a page that was cut short.
  return bytes === null ? '' : new TextDecoder().decode(bytes);
}

export function liveGraphSource(options: {
  readonly fetch: FetchLike;
  readonly tenantId: string;
  readonly credentials: GraphCredentials;
}): GraphPageSource {
  const { tenantId, credentials } = options;
  const fetchFn = options.fetch;
  let token: string | null = null;

  async function accessToken(signal: AbortSignal): Promise<string> {
    if (!UUID.test(tenantId)) throw new WorkerError('graph_tenant_invalid');
    const form = new URLSearchParams({
      client_id: credentials.clientId,
      client_secret: credentials.clientSecret,
      scope: GRAPH_SCOPE,
      grant_type: 'client_credentials',
    });
    const response = await fetchFn(tokenUrl(tenantId.toLowerCase()), {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
      body: form.toString(),
      redirect: 'manual',
      signal,
    });
    const text = await bodyText(response);
    if (response.status !== 200) {
      throw new WorkerError(response.status === 400 || response.status === 401 ? 'graph_auth' : `graph_token_${response.status}`);
    }
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      throw new WorkerError('graph_token_invalid');
    }
    if (!isRecord(json) || typeof json.access_token !== 'string' || json.access_token === '' || /\s/.test(json.access_token)) {
      throw new WorkerError('graph_token_invalid');
    }
    return json.access_token;
  }

  return {
    async page(next, signal) {
      token ??= await accessToken(signal);
      const url = next ?? `${GRAPH_ORIGIN}${GRAPH_SKUS_PATH}`;
      // The bearer token is only ever sent to the Graph collection itself.
      if (validNextLink(url) === null) throw new WorkerError('graph_bad_link');
      const response = await fetchFn(url, {
        method: 'GET',
        headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
        redirect: 'manual',
        signal,
      });
      return { status: response.status, body: await bodyText(response) };
    },
  };
}

// ---------------------------------------------------------------------------
// Fixture source (mock mode)
// ---------------------------------------------------------------------------
/**
 * Fixture layout: `<tenantId>/page-1.json` holds the first answer exactly as Graph would
 * send it. A continuation link of the form `.../subscribedSkus?$skiptoken=<name>` leads to
 * `<tenantId>/<name>.json`. `read` returns the file's text, or null when there is none.
 */
export function createGraphFixtureProvider(read: (relativePath: string) => Promise<string | null>): GraphFixtureProvider {
  return {
    async page(tenantId, page) {
      const name = page ?? 'page-1';
      if (!UUID.test(tenantId) || !PAGE_NAME.test(name)) return null;
      const body = await read(`${tenantId.toLowerCase()}/${name}.json`);
      return body === null ? null : { status: 200, body };
    },
  };
}

export function fixtureGraphSource(provider: GraphFixtureProvider, tenantId: string): GraphPageSource {
  return {
    async page(next) {
      let name: string | null = null;
      if (next !== null) {
        name = new URL(next).searchParams.get('$skiptoken');
        if (name === null || !PAGE_NAME.test(name)) throw new WorkerError('graph_bad_link');
      }
      const page = await provider.page(tenantId, name);
      if (page === null) throw new WorkerError('graph_fixture_missing');
      return page;
    },
  };
}
