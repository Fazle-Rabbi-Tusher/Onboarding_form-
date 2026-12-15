// Chooses the helpdesk adapter for one job.
//
// The adapter name comes from the company's approved mapping, as returned by the database.
// The outbound policy is asked first. If that adapter may not be used, cannot be built or
// lacks its credential, the job is told why. No other adapter is ever tried in its place.
import { isPlainEmail } from '../config.ts';
import { type Runtime } from '../runtime.ts';
import { resolveSecret } from '../secrets.ts';
import { isRecord } from '../worker-api.ts';
import { type HelpdeskAdapter } from './adapter.ts';
import { createConnectWiseAdapter, parseConnectWiseCredentials, parseConnectWiseDestination } from './connectwise.ts';
import { createEmailAdapter } from './email.ts';
import { createMockAdapter } from './mock.ts';

export type AdapterSelection =
  | { readonly ok: true; readonly adapter: HelpdeskAdapter }
  /** `permanent` means the instruction itself is unusable; otherwise the job waits and is tried again. */
  | { readonly ok: false; readonly errorCode: string; readonly permanent: boolean };

export interface AdapterSpec {
  readonly adapter: string;
  readonly destination: unknown;
  readonly secretRef: string | null;
  /** The portal company the ticket belongs to. */
  readonly companyId: string;
}

function refuse(errorCode: string, permanent: boolean): AdapterSelection {
  return { ok: false, errorCode, permanent };
}

export function selectHelpdeskAdapter(runtime: Runtime, spec: AdapterSpec): AdapterSelection {
  const decision = runtime.policy.helpdesk(spec.adapter);
  if (!decision.allowed) return refuse(decision.errorCode, decision.permanent);

  if (spec.adapter === 'mock') {
    if (!isRecord(spec.destination)) return refuse('destination_invalid', true);
    return { ok: true, adapter: createMockAdapter({ api: runtime.api, companyId: spec.companyId, faults: runtime.mockFaults }) };
  }

  if (spec.adapter === 'email') {
    const to = isRecord(spec.destination) && typeof spec.destination.to === 'string' ? spec.destination.to.trim().toLowerCase() : null;
    if (to === null || !isPlainEmail(to)) return refuse('destination_invalid', true);
    if (runtime.mailer === null || runtime.config.mail === null) return refuse('mailer_unavailable', false);
    return {
      ok: true,
      adapter: createEmailAdapter({ mailer: runtime.mailer, from: runtime.config.mail.from, to, publicUrl: runtime.config.publicUrl }),
    };
  }

  if (spec.adapter === 'connectwise') {
    const destination = parseConnectWiseDestination(spec.destination);
    if (destination === null) return refuse('destination_invalid', true);
    if (runtime.config.connectwiseBaseUrl === null) return refuse('adapter_disabled', false);
    // The credential is read now, at the moment of the call, and is never stored.
    const secret = resolveSecret(runtime.secrets, spec.secretRef);
    if (!secret.ok) return refuse(secret.errorCode, false);
    const credentials = parseConnectWiseCredentials(secret.value);
    if (credentials === null) return refuse('secret_invalid', false);
    return {
      ok: true,
      adapter: createConnectWiseAdapter({
        fetch: runtime.fetch,
        baseUrl: runtime.config.connectwiseBaseUrl,
        destination,
        credentials,
        publicUrl: runtime.config.publicUrl,
      }),
    };
  }

  return refuse('adapter_unknown', true);
}
