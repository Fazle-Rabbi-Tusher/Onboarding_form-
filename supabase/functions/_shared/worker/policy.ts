// The one place that decides whether anything may leave the worker.
//
// Every handler asks here before it touches a mailbox, a helpdesk, a vendor or a scanner.
// A refusal is reported to the database as "not sent" with a code. It is never reported as
// sent, and a refused adapter is never replaced by another one.
import { type WorkerConfig } from './config.ts';
import { HELPDESK_ADAPTER_NAMES, type HelpdeskAdapterName, type ScannerMode } from './types.ts';

export type Decision =
  | { readonly allowed: true }
  | {
      readonly allowed: false;
      readonly errorCode: string;
      /** True when retrying can never help (the instruction itself is unusable). */
      readonly permanent: boolean;
    };

const ALLOW: Decision = { allowed: true };

function deny(errorCode: string, permanent = false): Decision {
  return { allowed: false, errorCode, permanent };
}

export interface PolicyFacts {
  /** A mail transport was built and handed to the worker. */
  readonly mailerAvailable: boolean;
  /** An object store for the private bucket was built and handed to the worker. */
  readonly storageAvailable: boolean;
}

export interface OutboundPolicy {
  readonly mode: 'mock' | 'live';
  /** May a ticket be sent through this adapter? */
  helpdesk(adapter: string): Decision;
  /** May notification and alert email be sent? */
  email(): Decision;
  /** May the worker call Microsoft Graph over the network? */
  graphNetwork(): Decision;
  /** May the worker call the scanning service over the network? */
  scannerNetwork(): Decision;
  /** What the worker honestly reports as usable right now. */
  reportedAdapters(): string[];
  reportedScanner(): ScannerMode;
}

export function createOutboundPolicy(config: WorkerConfig, facts: PolicyFacts): OutboundPolicy {
  const live = config.outboundMode === 'live';
  const mailOk = facts.mailerAvailable && config.mail !== null;

  function helpdesk(adapter: string): Decision {
    if (!(HELPDESK_ADAPTER_NAMES as readonly string[]).includes(adapter)) {
      return deny('adapter_unknown', true);
    }
    const name = adapter as HelpdeskAdapterName;
    if (!live) {
      // Mock mode has exactly one helpdesk: the stand-in inside the local database.
      return name === 'mock' ? ALLOW : deny('outbound_disabled');
    }
    // Live mode: only what this environment explicitly enables.
    if (!config.helpdeskAdapters.includes(name)) return deny('adapter_disabled');
    if (name === 'email' && !mailOk) return deny('mailer_unavailable');
    if (name === 'connectwise' && config.connectwiseBaseUrl === null) return deny('adapter_disabled');
    return ALLOW;
  }

  function email(): Decision {
    if (!mailOk) return deny('mailer_unavailable');
    if (live) return ALLOW;
    // Mock mode delivers only to a mail catcher on this machine.
    return config.mail?.smtpLoopback === true ? ALLOW : deny('outbound_disabled');
  }

  function graphNetwork(): Decision {
    if (!live) return deny('outbound_disabled');
    return config.graphEnabled ? ALLOW : deny('graph_disabled');
  }

  function scannerNetwork(): Decision {
    return live ? ALLOW : deny('outbound_disabled');
  }

  function reportedScanner(): ScannerMode {
    if (!facts.storageAvailable) return 'none';
    if (config.scanner === 'mock') return config.env === 'local' && !live ? 'mock' : 'none';
    if (config.scanner === 'clamav') return live && config.clamavUrl !== null ? 'clamav' : 'none';
    return 'none';
  }

  /**
   * Adapters this worker is set up to use. Whether anything may actually leave is reported
   * separately as the outbound mode, so an operator can see "configured, outbound still off".
   */
  function reportedAdapters(): string[] {
    const out: string[] = [];
    if (!live || config.helpdeskAdapters.includes('mock')) out.push('mock');
    if (config.helpdeskAdapters.includes('email') && mailOk) out.push('email');
    if (config.helpdeskAdapters.includes('connectwise') && config.connectwiseBaseUrl !== null) out.push('connectwise');
    if (config.graphEnabled) out.push('graph');
    return out;
  }

  return { mode: config.outboundMode, helpdesk, email, graphNetwork, scannerNetwork, reportedAdapters, reportedScanner };
}
