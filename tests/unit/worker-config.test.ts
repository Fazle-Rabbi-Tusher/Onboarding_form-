import { describe, expect, it } from 'vitest';
import { ConfigError, parseSharedSecret, parseWorkerConfig } from '../../supabase/functions/_shared/worker/config.ts';
import { liveEnv, localEnv } from '../fixtures/worker/harness.ts';

/** Runs the parser and returns the error it must throw. */
function refusal(env: Record<string, string | undefined>): ConfigError {
  try {
    parseWorkerConfig(env);
  } catch (error) {
    if (error instanceof ConfigError) return error;
    throw error;
  }
  throw new Error('the configuration was accepted');
}

describe('worker configuration', () => {
  it('accepts the local defaults and starts in mock mode', () => {
    const { config, connections } = parseWorkerConfig(localEnv());
    expect(config.env).toBe('local');
    expect(config.outboundMode).toBe('mock');
    expect(config.publicUrl).toBe('https://localhost:8443');
    expect(config.mail).toEqual({ from: 'portal@ictechnology.example', smtpLoopback: true });
    expect(config.helpdeskAdapters).toEqual(['mock']);
    expect(config.graphEnabled).toBe(false);
    expect(config.scanner).toBe('none');
    expect(config.storageUrl).toBeNull();
    expect(config.batchSize).toBe(10);
    expect(config.timeBudgetMs).toBe(20_000);
    expect(config.jobTimeoutMs).toBe(10_000);
    expect(config.leaseSeconds).toBe(60);
    expect(connections.databaseLoopback).toBe(true);
    expect(connections.storageServiceKey).toBeNull();
  });

  it('keeps connection strings and keys out of the object the core works with', () => {
    const { config } = parseWorkerConfig(
      localEnv({ SUPABASE_URL: 'http://127.0.0.1:54321', SUPABASE_SERVICE_ROLE_KEY: 'synthetic-service-key', PORTAL_SCANNER: 'mock' }),
    );
    const text = JSON.stringify(config);
    expect(text).not.toContain('synthetic-local-password');
    expect(text).not.toContain('synthetic-service-key');
    expect(text).not.toContain('postgresql://');
  });

  it('names the variable and never repeats its value', () => {
    const secretLooking = 'postgresql://portal_worker:hunter2-do-not-print@db.example.invalid:5432/postgres';
    const error = refusal(localEnv({ WORKER_DATABASE_URL: secretLooking }));
    expect(error.variable).toBe('WORKER_DATABASE_URL');
    expect(error.message).toContain('WORKER_DATABASE_URL');
    expect(error.message).not.toContain('hunter2');
    expect(error.message).not.toContain('db.example.invalid');

    const mode = refusal(localEnv({ PORTAL_OUTBOUND_MODE: 'LIVE-please' }));
    expect(mode.variable).toBe('PORTAL_OUTBOUND_MODE');
    expect(mode.message).not.toContain('LIVE-please');
  });

  it.each([
    ['PORTAL_ENV', undefined],
    ['PORTAL_ENV', 'dev'],
    ['PORTAL_ENV', ''],
    ['PORTAL_OUTBOUND_MODE', 'on'],
    ['PORTAL_PUBLIC_URL', undefined],
    ['PORTAL_PUBLIC_URL', 'not a url'],
    ['PORTAL_PUBLIC_URL', 'http://localhost:8443/app'],
    ['PORTAL_PUBLIC_URL', 'https://user:pw@localhost:8443'],
    ['PORTAL_PUBLIC_URL', 'https://portal.ictechnology.example'],
    ['WORKER_DATABASE_URL', undefined],
    ['WORKER_DATABASE_URL', 'mysql://portal_worker:x@127.0.0.1/db'],
    ['WORKER_DATABASE_URL', 'postgresql://postgres:x@127.0.0.1:54322/postgres'],
    ['WORKER_DATABASE_URL', 'postgresql://supabase_admin:x@127.0.0.1:54322/postgres'],
    ['WORKER_DATABASE_URL', 'postgresql://portal_worker:x@db.example.invalid:5432/postgres'],
    ['SMTP_URL', 'http://127.0.0.1:54325'],
    ['MAIL_FROM', undefined],
    ['MAIL_FROM', 'Portal <portal@ictechnology.example>'],
    ['MAIL_FROM', 'a@b.example, c@d.example'],
    ['ONCALL_EMAIL', 'oncall@ictechnology.example\r\nBcc: x@y.example'],
    ['PORTAL_HELPDESK_ADAPTERS', 'mock,zendesk'],
    ['GRAPH_SYNC_ENABLED', 'yes'],
    ['PORTAL_SCANNER', 'virustotal'],
    ['WORKER_BATCH_SIZE', '0'],
    ['WORKER_BATCH_SIZE', '51'],
    ['WORKER_BATCH_SIZE', '10; drop'],
    ['WORKER_TIME_BUDGET_MS', '500'],
    ['WORKER_JOB_TIMEOUT_MS', '1e3'],
    ['WORKER_DATABASE_CA', 'not a certificate'],
  ])('refuses to start when %s is %j', (name, value) => {
    const error = refusal(localEnv({ [name]: value }));
    expect(error.variable).toBe(name);
    if (typeof value === 'string' && value.length > 3) expect(error.message).not.toContain(value);
  });

  it('refuses live outbound on a developer machine', () => {
    expect(refusal(localEnv({ PORTAL_OUTBOUND_MODE: 'live' })).variable).toBe('PORTAL_OUTBOUND_MODE');
  });

  it('refuses a deployed environment that points at this machine, and the reverse', () => {
    expect(refusal(liveEnv({ WORKER_DATABASE_URL: 'postgresql://portal_worker:x@127.0.0.1:54322/postgres' })).variable).toBe('WORKER_DATABASE_URL');
    expect(refusal(liveEnv({ PORTAL_PUBLIC_URL: 'https://localhost:8443' })).variable).toBe('PORTAL_PUBLIC_URL');
    expect(refusal(liveEnv({ PORTAL_PUBLIC_URL: 'http://portal.ictechnology.example' })).variable).toBe('PORTAL_PUBLIC_URL');
    expect(refusal(localEnv({ SUPABASE_URL: 'https://project.supabase.invalid', SUPABASE_SERVICE_ROLE_KEY: 'k' })).variable).toBe('SUPABASE_URL');
  });

  it('accepts a pooled connection user name of the worker role only', () => {
    const { config } = parseWorkerConfig(liveEnv());
    expect(config.env).toBe('staging');
    expect(config.outboundMode).toBe('live');
    expect(refusal(liveEnv({ WORKER_DATABASE_URL: 'postgresql://postgres.projectref:x@db.internal.invalid:6543/postgres' })).variable).toBe('WORKER_DATABASE_URL');
  });

  it('enables no helpdesk adapter in live mode until one is listed', () => {
    expect(parseWorkerConfig(liveEnv()).config.helpdeskAdapters).toEqual([]);
    expect(parseWorkerConfig(liveEnv({ PORTAL_HELPDESK_ADAPTERS: 'email' })).config.helpdeskAdapters).toEqual(['email']);
  });

  it('requires what a listed adapter needs', () => {
    expect(refusal(liveEnv({ PORTAL_HELPDESK_ADAPTERS: 'connectwise' })).variable).toBe('CONNECTWISE_BASE_URL');
    expect(refusal(liveEnv({ PORTAL_HELPDESK_ADAPTERS: 'connectwise', CONNECTWISE_BASE_URL: 'https://psa.ictechnology.example/v4_6_release' })).variable).toBe('CONNECTWISE_BASE_URL');
    expect(refusal(liveEnv({ PORTAL_HELPDESK_ADAPTERS: 'connectwise', CONNECTWISE_BASE_URL: 'http://psa.ictechnology.example/v4_6_release/apis/3.0' })).variable).toBe('CONNECTWISE_BASE_URL');
    const ok = parseWorkerConfig(
      liveEnv({ PORTAL_HELPDESK_ADAPTERS: 'email, connectwise', CONNECTWISE_BASE_URL: 'https://psa.ictechnology.example/v4_6_release/apis/3.0/' }),
    );
    expect(ok.config.helpdeskAdapters).toEqual(['email', 'connectwise']);
    expect(ok.config.connectwiseBaseUrl).toBe('https://psa.ictechnology.example/v4_6_release/apis/3.0');
    expect(refusal(localEnv({ SMTP_URL: undefined, MAIL_FROM: undefined, PORTAL_HELPDESK_ADAPTERS: 'email' })).variable).toBe('SMTP_URL');
  });

  it('requires a mail transport before outbound can be live', () => {
    expect(refusal(liveEnv({ SMTP_URL: undefined })).variable).toBe('SMTP_URL');
  });

  it('refuses the local test sender address in production', () => {
    expect(refusal(liveEnv({ PORTAL_ENV: 'production' })).variable).toBe('MAIL_FROM');
  });

  it('allows the simulated scanner on a developer machine only, and only with storage', () => {
    expect(refusal(localEnv({ PORTAL_SCANNER: 'mock' })).variable).toBe('SUPABASE_URL');
    expect(refusal(localEnv({ PORTAL_SCANNER: 'mock', SUPABASE_URL: 'http://127.0.0.1:54321' })).variable).toBe('SUPABASE_SERVICE_ROLE_KEY');
    const local = parseWorkerConfig(localEnv({ PORTAL_SCANNER: 'mock', SUPABASE_URL: 'http://127.0.0.1:54321', SUPABASE_SERVICE_ROLE_KEY: 'synthetic-key' }));
    expect(local.config.scanner).toBe('mock');
    expect(local.config.storageUrl).toBe('http://127.0.0.1:54321');
    expect(local.connections.storageServiceKey).toBe('synthetic-key');
    expect(
      refusal(liveEnv({ PORTAL_SCANNER: 'mock', SUPABASE_URL: 'https://project.supabase.invalid', SUPABASE_SERVICE_ROLE_KEY: 'synthetic-key' })).variable,
    ).toBe('PORTAL_SCANNER');
  });

  it('accepts only a scanning service that IC Technology runs', () => {
    const storage = { SUPABASE_URL: 'https://project.supabase.invalid', SUPABASE_SERVICE_ROLE_KEY: 'synthetic-key' };
    expect(refusal(liveEnv({ ...storage, PORTAL_SCANNER: 'clamav' })).variable).toBe('CLAMAV_SCAN_URL');
    expect(refusal(liveEnv({ ...storage, PORTAL_SCANNER: 'clamav', CLAMAV_SCAN_URL: 'https://www.virustotal.com/api/v3/files' })).variable).toBe('CLAMAV_SCAN_URL');
    expect(refusal(liveEnv({ ...storage, PORTAL_SCANNER: 'clamav', CLAMAV_SCAN_URL: 'http://scan.ictechnology.example/scan' })).variable).toBe('CLAMAV_SCAN_URL');
    const ok = parseWorkerConfig(liveEnv({ ...storage, PORTAL_SCANNER: 'clamav', CLAMAV_SCAN_URL: 'https://scan.ictechnology.example/scan' }));
    expect(ok.config.scanner).toBe('clamav');
    expect(ok.config.clamavUrl).toBe('https://scan.ictechnology.example/scan');
  });

  it('keeps one job inside the time allowed for a run and sizes the lease from it', () => {
    expect(refusal(localEnv({ WORKER_TIME_BUDGET_MS: '5000', WORKER_JOB_TIMEOUT_MS: '6000' })).variable).toBe('WORKER_JOB_TIMEOUT_MS');
    expect(parseWorkerConfig(localEnv({ WORKER_TIME_BUDGET_MS: '60000', WORKER_JOB_TIMEOUT_MS: '30000' })).config.leaseSeconds).toBe(75);
  });
});

describe('shared secret', () => {
  it('refuses a missing or short secret without echoing it', () => {
    expect(() => parseSharedSecret({})).toThrow(ConfigError);
    try {
      parseSharedSecret({ WORKER_SHARED_SECRET: 'too-short-secret' });
      throw new Error('accepted');
    } catch (error) {
      expect(error).toBeInstanceOf(ConfigError);
      expect((error as ConfigError).message).toContain('WORKER_SHARED_SECRET');
      expect((error as ConfigError).message).not.toContain('too-short-secret');
    }
  });

  it('refuses a secret with spaces or control characters', () => {
    expect(() => parseSharedSecret({ WORKER_SHARED_SECRET: `${'a'.repeat(31)} b` })).toThrow(ConfigError);
    expect(() => parseSharedSecret({ WORKER_SHARED_SECRET: `${'a'.repeat(40)}\n` })).toThrow(ConfigError);
  });

  it('accepts 32 printable characters', () => {
    const secret = 'synthetic-'.repeat(4);
    expect(parseSharedSecret({ WORKER_SHARED_SECRET: secret })).toBe(secret);
  });
});
