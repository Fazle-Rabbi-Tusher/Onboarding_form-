// The stand-in helpdesk. Tickets live in a table of the portal's own database and are
// reached only through `worker_api.mock_ticket_*`, so nothing leaves the machine.
//
// Faults can be injected to rehearse the failure modes of a real helpdesk. The fault plan
// is handed to the worker in code by a test; no environment variable or configuration
// value can switch a fault on.
import { WorkerError, safeErrorCode } from '../errors.ts';
import { EXTERNAL_REF, REFERENCE, type TicketFacts } from '../instructions.ts';
import { type WorkerApi } from '../worker-api.ts';
import {
  type AdapterCall,
  type CreateResult,
  type HelpdeskAdapter,
  type HelpdeskCapabilities,
  type LookupResult,
  type UpdateResult,
} from './adapter.ts';

/**
 *   fail_before_send     the request never leaves; nothing is created
 *   timeout_after_send   the ticket is created, then the answer never arrives
 *   duplicate            the helpdesk ends up with two tickets and the answer is lost
 */
export type MockFault = 'fail_before_send' | 'timeout_after_send' | 'duplicate';

export interface MockFaultPlan {
  /** Asked once for every create call. A returned fault applies to that call only. */
  take(reference: string, attempt: number): MockFault | null;
}

/** A plan that plays the listed faults for a reference in order, one per create call. */
export function scriptedMockFaults(script: Readonly<Record<string, readonly MockFault[]>>): MockFaultPlan {
  const remaining = new Map<string, MockFault[]>();
  for (const [reference, faults] of Object.entries(script)) remaining.set(reference, [...faults]);
  return {
    take(reference) {
      return remaining.get(reference)?.shift() ?? null;
    },
  };
}

function untilAborted(signal: AbortSignal): Promise<never> {
  return new Promise<never>((_, reject) => {
    const fail = (): void => reject(new WorkerError('timeout'));
    if (signal.aborted) fail();
    else signal.addEventListener('abort', fail, { once: true });
  });
}

export function createMockAdapter(options: {
  readonly api: WorkerApi;
  readonly companyId: string;
  readonly faults?: MockFaultPlan | undefined;
}): HelpdeskAdapter {
  const { api, companyId, faults } = options;
  const capabilities: HelpdeskCapabilities = { confirmsCreate: true, lookup: true, confirmsUpdate: true };

  async function create(ticket: TicketFacts, call: AdapterCall): Promise<CreateResult> {
    if (!REFERENCE.test(ticket.reference)) return { outcome: 'not_sent', errorCode: 'reference_invalid', permanent: true };
    const fault = faults?.take(ticket.reference, call.attempt) ?? null;
    if (fault === 'fail_before_send') {
      return { outcome: 'not_sent', errorCode: 'mock_fail_before_send', permanent: false };
    }
    call.markSendStarted();
    const externalRef = await api.mockTicketCreate(companyId, ticket.reference, ticket.state, ticket.pending);
    if (fault === 'duplicate') {
      await api.mockTicketCreate(companyId, ticket.reference, ticket.state, ticket.pending);
      return { outcome: 'unknown', errorCode: 'mock_duplicate' };
    }
    if (fault === 'timeout_after_send') return untilAborted(call.signal);
    return { outcome: 'created', externalRef };
  }

  async function lookupByReference(reference: string): Promise<LookupResult> {
    if (!REFERENCE.test(reference)) return { outcome: 'unavailable', errorCode: 'reference_invalid' };
    try {
      const found = await api.mockTicketLookup(companyId, reference);
      if (found.count === 0) return { outcome: 'not_found' };
      if (found.count > 1) return { outcome: 'ambiguous', count: found.count };
      if (found.externalRef === null || !EXTERNAL_REF.test(found.externalRef)) {
        return { outcome: 'unavailable', errorCode: 'missing_reference' };
      }
      return { outcome: 'found', externalRef: found.externalRef };
    } catch (error) {
      return { outcome: 'unavailable', errorCode: safeErrorCode(error) };
    }
  }

  async function update(ticket: TicketFacts, call: AdapterCall): Promise<UpdateResult> {
    if (ticket.externalRef === null) return { outcome: 'not_sent', errorCode: 'no_ticket_reference', permanent: true };
    call.markSendStarted();
    const updated = await api.mockTicketUpdate(companyId, ticket.externalRef, ticket.state, ticket.pending);
    return updated ? { outcome: 'updated' } : { outcome: 'not_sent', errorCode: 'ticket_not_found', permanent: true };
  }

  return { name: 'mock', capabilities: () => capabilities, create, lookupByReference, update };
}
