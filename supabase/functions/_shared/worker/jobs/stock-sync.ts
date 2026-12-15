// stock.sync: read licence totals for one company's tenant and hand the snapshot to the
// database, which decides whether to apply it.
//
// The worker reports a snapshot only when the read was complete and came from the tenant on
// record. Every other ending is reported as a failure, so the database keeps the last
// verified counts and shows the error beside them. A failed read is never reported as zero.
import {
  fixtureGraphSource,
  liveGraphSource,
  parseGraphCredentials,
  readSubscribedSkus,
  type GraphPageSource,
} from '../graph/client.ts';
import { parseStockSyncInstruction } from '../instructions.ts';
import { type Runtime } from '../runtime.ts';
import { resolveSecret } from '../secrets.ts';
import { delivered, failed, retry, type JobCall, type JobResult } from './types.ts';

export async function handleStockSync(runtime: Runtime, instruction: Readonly<Record<string, unknown>>, call: JobCall): Promise<JobResult> {
  const parsed = parseStockSyncInstruction(instruction);
  if (!parsed.ok) return failed('instruction_invalid');
  const sync = parsed.value;

  let source: GraphPageSource;
  if (runtime.policy.mode === 'live') {
    const decision = runtime.policy.graphNetwork();
    if (!decision.allowed) return retry(decision.errorCode);
    // The credential is read now and lives only for this call.
    const secret = resolveSecret(runtime.secrets, sync.secretRef);
    if (!secret.ok) return retry(secret.errorCode);
    const credentials = parseGraphCredentials(secret.value);
    if (credentials === null) return retry('secret_invalid');
    source = liveGraphSource({ fetch: runtime.fetch, tenantId: sync.tenantRef, credentials });
  } else {
    // Mock mode never calls Microsoft. It reads recorded answers, when a test or the local
    // runner supplied some.
    if (runtime.graphFixtures === null) return retry('outbound_disabled');
    source = fixtureGraphSource(runtime.graphFixtures, sync.tenantRef);
  }

  const read = await readSubscribedSkus(
    source,
    { tenantId: sync.tenantRef, skuIds: sync.skuIds, sequence: sync.sequence, now: runtime.clock.now() },
    call.signal,
  );
  if (!read.ok) {
    const log = { pages: read.pages };
    return read.permanent ? failed(read.errorCode, log) : retry(read.errorCode, log);
  }
  return delivered({ snapshot: read.snapshot }, { pages: read.pages, count: read.snapshot.items.length });
}
