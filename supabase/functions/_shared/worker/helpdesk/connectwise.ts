// ConnectWise PSA (Manage) REST adapter.
//
// UNVERIFIED CONTRACT. This adapter was written from the public description of the
// ConnectWise PSA REST API and has only ever been run against a fake HTTP server in the
// test suite. Before it is enabled for any company, every point below must be confirmed
// against the real PSA instance and the permissions of the API member it uses:
//
//   base URL        e.g. https://api-au.myconnectwise.net/v4_6_release/apis/3.0 (the release
//                   segment differs between cloud regions and on-premises installs)
//   authentication  Authorization: Basic base64("{companyId}+{publicKey}:{privateKey}")
//                   plus a `clientId` header identifying this integration
//   create          POST  {base}/service/tickets            -> 201 with { id }
//   find            GET   {base}/service/tickets?conditions=company/id={id} and summary like "{REF} - %"
//   update          PATCH {base}/service/tickets/{id}       (JSON Patch: replace `summary`)
//                   POST  {base}/service/tickets/{id}/notes (an internal note with the status)
//   to confirm      field names of the ticket and note bodies, the `conditions` syntax and
//                   its quoting, the JSON Patch path form, paging, rate limits, and that the
//                   API member's security role allows exactly: read, add and edit service
//                   tickets and add ticket notes on the mapped boards, and nothing else
//
// It is disabled unless PORTAL_OUTBOUND_MODE is `live`, PORTAL_HELPDESK_ADAPTERS lists
// `connectwise`, CONNECTWISE_BASE_URL is set and the company's approved mapping names it.
//
// The portal reference is the stable start of the ticket summary ("ACME-0001 - ..."). A
// look-up matches on that prefix within the mapped PSA company, so a ticket whose summary
// was edited to remove the reference can no longer be found by the portal.
//
// The ticket carries the reference, the kind of request, its urgency and status, when it
// takes effect and a link back to the portal. It carries no form answers.
import { base64Encode, utf8 } from '../crypto.ts';
import { definitelyNotSent, isAbort } from '../errors.ts';
import { REFERENCE, type TicketFacts } from '../instructions.ts';
import { discardBody, readJson, type FetchLike } from '../net.ts';
import { parseSecretFields } from '../secrets.ts';
import { isRecord } from '../worker-api.ts';
import {
  summaryPrefix,
  ticketBody,
  ticketSummary,
  updateNote,
  type AdapterCall,
  type CreateResult,
  type HelpdeskAdapter,
  type HelpdeskCapabilities,
  type LookupResult,
  type UpdateResult,
} from './adapter.ts';

export interface ConnectWiseDestination {
  readonly companyId: number;
  readonly boardId: number;
  readonly serviceTypeId: number | null;
  readonly contactId: number | null;
  readonly priorityId: number | null;
}

export interface ConnectWiseCredentials {
  /** The PSA login company identifier (not a client company). */
  readonly companyId: string;
  readonly publicKey: string;
  readonly privateKey: string;
  readonly clientId: string;
}

const DESTINATION_KEYS = ['companyId', 'boardId', 'serviceTypeId', 'contactId', 'priorityId'] as const;
const TICKET_ID = /^[0-9]{1,12}$/;
const LOOKUP_PAGE_SIZE = 10;

function id(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1 && value <= 999_999_999 ? value : null;
}

/** The mapping's destination: PSA record ids only. Anything else is refused. */
export function parseConnectWiseDestination(value: unknown): ConnectWiseDestination | null {
  if (!isRecord(value)) return null;
  for (const key of Object.keys(value)) {
    if (!(DESTINATION_KEYS as readonly string[]).includes(key)) return null;
  }
  const companyId = id(value.companyId);
  const boardId = id(value.boardId);
  if (companyId === null || boardId === null) return null;
  const optional = (key: 'serviceTypeId' | 'contactId' | 'priorityId'): number | null | undefined => {
    if (value[key] === undefined) return null;
    return id(value[key]) ?? undefined;
  };
  const serviceTypeId = optional('serviceTypeId');
  const contactId = optional('contactId');
  const priorityId = optional('priorityId');
  if (serviceTypeId === undefined || contactId === undefined || priorityId === undefined) return null;
  return { companyId, boardId, serviceTypeId, contactId, priorityId };
}

/**
 * The credential behind a mapping's `secretRef`: one JSON object
 * {"companyId","publicKey","privateKey","clientId"} held in PORTAL_SECRET_<REF>.
 */
export function parseConnectWiseCredentials(secret: string): ConnectWiseCredentials | null {
  const fields = parseSecretFields(secret, ['companyId', 'publicKey', 'privateKey', 'clientId'] as const);
  if (fields === null) return null;
  // The user part of Basic authentication ends at the first colon.
  if (/[:\s]/.test(fields.companyId) || /[:\s]/.test(fields.publicKey) || /\s/.test(fields.privateKey)) return null;
  if (!/^[\x21-\x7e]{1,200}$/.test(fields.clientId)) return null;
  return fields;
}

export function connectWiseHeaders(credentials: ConnectWiseCredentials): Record<string, string> {
  const basic = base64Encode(utf8(`${credentials.companyId}+${credentials.publicKey}:${credentials.privateKey}`));
  return { Authorization: `Basic ${basic}`, clientId: credentials.clientId, Accept: 'application/json' };
}

export function createTicketBody(destination: ConnectWiseDestination, ticket: TicketFacts, publicUrl: string): Record<string, unknown> {
  const body: Record<string, unknown> = {
    summary: ticketSummary(ticket),
    board: { id: destination.boardId },
    company: { id: destination.companyId },
    initialDescription: ticketBody(ticket, publicUrl),
  };
  if (destination.serviceTypeId !== null) body.type = { id: destination.serviceTypeId };
  if (destination.contactId !== null) body.contact = { id: destination.contactId };
  if (destination.priorityId !== null) body.priority = { id: destination.priorityId };
  return body;
}

export function lookupUrl(baseUrl: string, destination: ConnectWiseDestination, reference: string): string {
  // The reference is letters, digits and one hyphen (checked by the caller), so it cannot
  // close the quoted string or add a wildcard.
  const conditions = `company/id=${destination.companyId} and summary like "${summaryPrefix(reference)}%"`;
  return `${baseUrl}/service/tickets?conditions=${encodeURIComponent(conditions)}&fields=${encodeURIComponent('id,summary')}&pageSize=${LOOKUP_PAGE_SIZE}`;
}

type Failure = { readonly outcome: 'not_sent'; readonly errorCode: string; readonly permanent: boolean } | { readonly outcome: 'unknown'; readonly errorCode: string };

/**
 * What an HTTP status means for a request that would create or change something.
 *   3xx            answered without acting (and never followed: the credentials stay here)
 *   400, 422       the PSA refused the content: trying again cannot help
 *   401, 403       credentials or permissions: nothing was done, an operator has to act
 *   404            wrong address (create) or the ticket is gone (update)
 *   408, 429       not processed; try later
 *   5xx            the PSA failed part-way: a ticket may exist
 */
export function classifyStatus(status: number, operation: 'create' | 'update'): Failure {
  if (status >= 300 && status < 400) return { outcome: 'not_sent', errorCode: 'connectwise_redirect', permanent: false };
  if (status === 400 || status === 422) return { outcome: 'not_sent', errorCode: 'connectwise_rejected', permanent: true };
  if (status === 401 || status === 403) return { outcome: 'not_sent', errorCode: 'connectwise_auth', permanent: false };
  if (status === 404) {
    return operation === 'update'
      ? { outcome: 'not_sent', errorCode: 'ticket_not_found', permanent: true }
      : { outcome: 'not_sent', errorCode: 'connectwise_not_found', permanent: false };
  }
  if (status === 408) return { outcome: 'not_sent', errorCode: 'connectwise_timeout', permanent: false };
  if (status === 429) return { outcome: 'not_sent', errorCode: 'connectwise_throttled', permanent: false };
  if (status >= 400 && status < 500) return { outcome: 'not_sent', errorCode: `connectwise_${status}`, permanent: true };
  return { outcome: 'unknown', errorCode: `connectwise_${status >= 100 && status < 600 ? status : 'status'}` };
}

/** A request that threw: only a refused or unresolved connection proves nothing was sent. */
function classifyThrown(error: unknown): Failure {
  if (definitelyNotSent(error)) return { outcome: 'not_sent', errorCode: 'connectwise_unreachable', permanent: false };
  return { outcome: 'unknown', errorCode: isAbort(error) ? 'timeout' : 'connectwise_interrupted' };
}

export function createConnectWiseAdapter(options: {
  readonly fetch: FetchLike;
  /** REST base ending in /apis/3.0, without a trailing slash. */
  readonly baseUrl: string;
  readonly destination: ConnectWiseDestination;
  readonly credentials: ConnectWiseCredentials;
  readonly publicUrl: string;
}): HelpdeskAdapter {
  const { baseUrl, destination, credentials, publicUrl } = options;
  const fetchFn = options.fetch;
  const capabilities: HelpdeskCapabilities = { confirmsCreate: true, lookup: true, confirmsUpdate: true };

  function send(url: string, method: 'GET' | 'POST' | 'PATCH', body: unknown, signal: AbortSignal): Promise<Response> {
    const headers = connectWiseHeaders(credentials);
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    return fetchFn(url, {
      method,
      headers,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      // A redirect is never followed: the Authorization header must not reach another host.
      redirect: 'manual',
      signal,
    });
  }

  async function create(ticket: TicketFacts, call: AdapterCall): Promise<CreateResult> {
    if (!REFERENCE.test(ticket.reference)) return { outcome: 'not_sent', errorCode: 'reference_invalid', permanent: true };
    const body = createTicketBody(destination, ticket, publicUrl);
    call.markSendStarted();
    let response: Response;
    try {
      response = await send(`${baseUrl}/service/tickets`, 'POST', body, call.signal);
    } catch (error) {
      return classifyThrown(error);
    }
    if (response.status >= 200 && response.status < 300) {
      const json = await readJson(response);
      const ticketId = isRecord(json) ? id(json.id) : null;
      // Accepted without a usable ticket number: it cannot be linked, so it is looked up.
      if (ticketId === null) return { outcome: 'unknown', errorCode: 'missing_reference' };
      return { outcome: 'created', externalRef: String(ticketId) };
    }
    await discardBody(response);
    return classifyStatus(response.status, 'create');
  }

  async function lookupByReference(reference: string, signal: AbortSignal): Promise<LookupResult> {
    if (!REFERENCE.test(reference)) return { outcome: 'unavailable', errorCode: 'reference_invalid' };
    let response: Response;
    try {
      response = await send(lookupUrl(baseUrl, destination, reference), 'GET', undefined, signal);
    } catch (error) {
      return { outcome: 'unavailable', errorCode: definitelyNotSent(error) ? 'connectwise_unreachable' : isAbort(error) ? 'timeout' : 'connectwise_interrupted' };
    }
    if (response.status !== 200) {
      await discardBody(response);
      return { outcome: 'unavailable', errorCode: `connectwise_${response.status >= 100 && response.status < 600 ? response.status : 'status'}` };
    }
    const json = await readJson(response);
    if (!Array.isArray(json)) return { outcome: 'unavailable', errorCode: 'invalid_response' };
    const prefix = summaryPrefix(reference);
    const ids: number[] = [];
    for (const row of json) {
      const ticketId = isRecord(row) ? id(row.id) : null;
      const summary = isRecord(row) && typeof row.summary === 'string' ? row.summary : null;
      // A row that does not carry the reference means the filter was not applied as written.
      // "No ticket" must never be concluded from an answer like that.
      if (ticketId === null || summary === null || !summary.startsWith(prefix)) {
        return { outcome: 'unavailable', errorCode: 'lookup_unreliable' };
      }
      ids.push(ticketId);
    }
    if (ids.length === 0) return { outcome: 'not_found' };
    const only = ids[0];
    if (ids.length > 1 || only === undefined) return { outcome: 'ambiguous', count: ids.length };
    return { outcome: 'found', externalRef: String(only) };
  }

  async function update(ticket: TicketFacts, call: AdapterCall): Promise<UpdateResult> {
    const ticketId = ticket.externalRef;
    if (ticketId === null || !TICKET_ID.test(ticketId)) {
      return { outcome: 'not_sent', errorCode: 'no_ticket_reference', permanent: true };
    }
    const base = `${baseUrl}/service/tickets/${ticketId}`;
    call.markSendStarted();
    try {
      // 1. Keep the markers in the title current (urgent, pending approval, cancellation).
      const patched = await send(base, 'PATCH', [{ op: 'replace', path: 'summary', value: ticketSummary(ticket) }], call.signal);
      await discardBody(patched);
      if (patched.status < 200 || patched.status >= 300) return classifyStatus(patched.status, 'update');
      // 2. Say what changed, as an internal note.
      const noted = await send(
        `${base}/notes`,
        'POST',
        { text: updateNote(ticket, publicUrl), detailDescriptionFlag: false, internalAnalysisFlag: true, resolutionFlag: false },
        call.signal,
      );
      await discardBody(noted);
      if (noted.status < 200 || noted.status >= 300) return classifyStatus(noted.status, 'update');
      return { outcome: 'updated' };
    } catch (error) {
      return classifyThrown(error);
    }
  }

  return { name: 'connectwise', capabilities: () => capabilities, create, lookupByReference, update };
}
