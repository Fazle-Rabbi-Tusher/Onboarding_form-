// ticket.create and ticket.update.
import { selectHelpdeskAdapter } from '../helpdesk/select.ts';
import { parseTicketInstruction } from '../instructions.ts';
import { type Runtime } from '../runtime.ts';
import { delivered, failed, retry, unknown, type JobCall, type JobResult } from './types.ts';

export async function handleTicket(runtime: Runtime, instruction: Readonly<Record<string, unknown>>, call: JobCall): Promise<JobResult> {
  const parsed = parseTicketInstruction(instruction);
  if (!parsed.ok) return failed('instruction_invalid');
  const { kind, ticket } = parsed.value;

  // The adapter named by the approved mapping, or no adapter at all.
  const selection = selectHelpdeskAdapter(runtime, {
    adapter: parsed.value.adapter,
    destination: parsed.value.destination,
    secretRef: parsed.value.secretRef,
    companyId: call.companyId,
  });
  if (!selection.ok) return selection.permanent ? failed(selection.errorCode) : retry(selection.errorCode);
  const adapter = selection.adapter;
  const log = { adapter: adapter.name };

  if (kind === 'ticket.update') {
    const updated = await adapter.update(ticket, call);
    switch (updated.outcome) {
      case 'updated':
        return delivered(undefined, log);
      case 'accepted_unconfirmed':
        return { outcome: 'accepted_unconfirmed', log };
      case 'not_sent':
        return updated.permanent ? failed(updated.errorCode, log) : retry(updated.errorCode, log);
      case 'unknown':
        return unknown(updated.errorCode, log);
    }
  }

  // An earlier attempt ended without a ticket. Where the helpdesk can be asked, look for
  // one by reference before creating: a ticket that exists is linked, never duplicated.
  if (call.attempt > 1 && adapter.capabilities().lookup) {
    const existing = await adapter.lookupByReference(ticket.reference, call.signal);
    if (existing.outcome === 'found') return delivered({ externalRef: existing.externalRef }, log);
    if (existing.outcome === 'ambiguous') return unknown('duplicate_tickets', log);
    if (existing.outcome === 'unavailable') return retry('lookup_failed', log);
  }

  const created = await adapter.create(ticket, call);
  switch (created.outcome) {
    case 'created':
      return delivered({ externalRef: created.externalRef }, log);
    case 'accepted_unconfirmed':
      return { outcome: 'accepted_unconfirmed', log };
    case 'not_sent':
      return created.permanent ? failed(created.errorCode, log) : retry(created.errorCode, log);
    case 'unknown':
      return unknown(created.errorCode, log);
  }
}
