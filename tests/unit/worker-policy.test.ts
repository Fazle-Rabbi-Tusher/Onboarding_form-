import { describe, expect, it } from 'vitest';
import { createOutboundPolicy } from '../../supabase/functions/_shared/worker/policy.ts';
import { liveConfig, localConfig } from '../fixtures/worker/harness.ts';

const everything = { mailerAvailable: true, storageAvailable: true };
const storage = { SUPABASE_URL: 'https://project.supabase.invalid', SUPABASE_SERVICE_ROLE_KEY: 'synthetic-key' };
const localStorage = { SUPABASE_URL: 'http://127.0.0.1:54321', SUPABASE_SERVICE_ROLE_KEY: 'synthetic-key' };

describe('outbound policy in mock mode (the default)', () => {
  const policy = createOutboundPolicy(localConfig(), everything);

  it('allows the stand-in helpdesk and nothing else', () => {
    expect(policy.mode).toBe('mock');
    expect(policy.helpdesk('mock')).toEqual({ allowed: true });
    expect(policy.helpdesk('email')).toEqual({ allowed: false, errorCode: 'outbound_disabled', permanent: false });
    expect(policy.helpdesk('connectwise')).toEqual({ allowed: false, errorCode: 'outbound_disabled', permanent: false });
  });

  it('keeps real adapters off even when they are configured', () => {
    // A staging environment that lists its adapters but has not switched outbound on.
    const staged = createOutboundPolicy(
      liveConfig({
        PORTAL_OUTBOUND_MODE: 'mock',
        PORTAL_HELPDESK_ADAPTERS: 'email,connectwise',
        CONNECTWISE_BASE_URL: 'https://psa.ictechnology.example/v4_6_release/apis/3.0',
      }),
      everything,
    );
    expect(staged.helpdesk('email').allowed).toBe(false);
    expect(staged.helpdesk('connectwise').allowed).toBe(false);
    expect(staged.helpdesk('mock').allowed).toBe(true);
    // Reported honestly: set up, but the mode says nothing leaves.
    expect(staged.reportedAdapters()).toEqual(['mock', 'email', 'connectwise']);
    expect(staged.mode).toBe('mock');
  });

  it('refuses an adapter name it does not know, for good', () => {
    expect(policy.helpdesk('servicenow')).toEqual({ allowed: false, errorCode: 'adapter_unknown', permanent: true });
    expect(policy.helpdesk('')).toEqual({ allowed: false, errorCode: 'adapter_unknown', permanent: true });
    expect(policy.helpdesk('constructor')).toEqual({ allowed: false, errorCode: 'adapter_unknown', permanent: true });
  });

  it('delivers mail only to a mail catcher on this machine', () => {
    expect(policy.email()).toEqual({ allowed: true });
    const remoteSmtp = createOutboundPolicy(liveConfig({ PORTAL_OUTBOUND_MODE: 'mock' }), everything);
    expect(remoteSmtp.email()).toEqual({ allowed: false, errorCode: 'outbound_disabled', permanent: false });
  });

  it('reports a missing mail transport as such', () => {
    const noMailer = createOutboundPolicy(localConfig(), { mailerAvailable: false, storageAvailable: false });
    expect(noMailer.email()).toEqual({ allowed: false, errorCode: 'mailer_unavailable', permanent: false });
    const noSmtp = createOutboundPolicy(localConfig({ SMTP_URL: undefined, MAIL_FROM: undefined }), everything);
    expect(noSmtp.email()).toEqual({ allowed: false, errorCode: 'mailer_unavailable', permanent: false });
  });

  it('makes no vendor or scanner network call', () => {
    expect(policy.graphNetwork()).toEqual({ allowed: false, errorCode: 'outbound_disabled', permanent: false });
    expect(policy.scannerNetwork()).toEqual({ allowed: false, errorCode: 'outbound_disabled', permanent: false });
    const graphOn = createOutboundPolicy(localConfig({ GRAPH_SYNC_ENABLED: 'true' }), everything);
    expect(graphOn.graphNetwork().allowed).toBe(false);
  });

  it('reports only what is usable', () => {
    expect(policy.reportedAdapters()).toEqual(['mock']);
    expect(policy.reportedScanner()).toBe('none');
    const withMock = createOutboundPolicy(localConfig({ ...localStorage, PORTAL_SCANNER: 'mock' }), everything);
    expect(withMock.reportedScanner()).toBe('mock');
    // Configured, but the store could not be built: no scanner.
    const noStore = createOutboundPolicy(localConfig({ ...localStorage, PORTAL_SCANNER: 'mock' }), { mailerAvailable: true, storageAvailable: false });
    expect(noStore.reportedScanner()).toBe('none');
    // A real scanner is a network call, so it does not count while outbound is off.
    const clam = createOutboundPolicy(
      liveConfig({ PORTAL_OUTBOUND_MODE: 'mock', ...storage, PORTAL_SCANNER: 'clamav', CLAMAV_SCAN_URL: 'https://scan.ictechnology.example/scan' }),
      everything,
    );
    expect(clam.reportedScanner()).toBe('none');
  });
});

describe('outbound policy in live mode', () => {
  it('enables only the adapters this environment lists', () => {
    const none = createOutboundPolicy(liveConfig(), everything);
    expect(none.helpdesk('mock')).toEqual({ allowed: false, errorCode: 'adapter_disabled', permanent: false });
    expect(none.helpdesk('email')).toEqual({ allowed: false, errorCode: 'adapter_disabled', permanent: false });
    expect(none.helpdesk('connectwise')).toEqual({ allowed: false, errorCode: 'adapter_disabled', permanent: false });
    expect(none.reportedAdapters()).toEqual([]);

    const emailOnly = createOutboundPolicy(liveConfig({ PORTAL_HELPDESK_ADAPTERS: 'email' }), everything);
    expect(emailOnly.helpdesk('email')).toEqual({ allowed: true });
    expect(emailOnly.helpdesk('connectwise').allowed).toBe(false);
    expect(emailOnly.reportedAdapters()).toEqual(['email']);
  });

  it('does not treat a listed adapter as usable without its transport', () => {
    const noMailer = createOutboundPolicy(liveConfig({ PORTAL_HELPDESK_ADAPTERS: 'email' }), { mailerAvailable: false, storageAvailable: false });
    expect(noMailer.helpdesk('email')).toEqual({ allowed: false, errorCode: 'mailer_unavailable', permanent: false });
    expect(noMailer.reportedAdapters()).toEqual([]);
  });

  it('sends mail and reaches the vendor only when enabled', () => {
    const base = createOutboundPolicy(liveConfig(), everything);
    expect(base.email()).toEqual({ allowed: true });
    expect(base.graphNetwork()).toEqual({ allowed: false, errorCode: 'graph_disabled', permanent: false });
    const graph = createOutboundPolicy(liveConfig({ GRAPH_SYNC_ENABLED: 'true' }), everything);
    expect(graph.graphNetwork()).toEqual({ allowed: true });
    expect(graph.reportedAdapters()).toEqual(['graph']);
  });

  it('reports the real scanner and never the simulated one', () => {
    const clam = createOutboundPolicy(
      liveConfig({ ...storage, PORTAL_SCANNER: 'clamav', CLAMAV_SCAN_URL: 'https://scan.ictechnology.example/scan' }),
      everything,
    );
    expect(clam.reportedScanner()).toBe('clamav');
    expect(clam.scannerNetwork()).toEqual({ allowed: true });
    expect(createOutboundPolicy(liveConfig(), everything).reportedScanner()).toBe('none');
  });
});
