// Typed, fail-safe worker configuration, shared by the Edge Function and the local runner.
//
// Anything missing, unknown or malformed stops the worker from starting. An error names
// the variable and what is wrong with it; it never repeats the value, because values here
// include connection strings and keys.
import {
  HELPDESK_ADAPTER_NAMES,
  type HelpdeskAdapterName,
  type OutboundMode,
  type PortalEnv,
  type ScannerMode,
} from './types.ts';

export type Env = Readonly<Record<string, string | undefined>>;

export class ConfigError extends Error {
  readonly variable: string;
  constructor(variable: string, problem: string) {
    super(`Configuration error: ${variable} ${problem}`);
    this.name = 'ConfigError';
    this.variable = variable;
  }
}

/** Everything the core needs to decide what to do. Holds no credential and no connection string. */
export interface WorkerConfig {
  readonly env: PortalEnv;
  readonly outboundMode: OutboundMode;
  /** Origin of the portal, used for links in messages, e.g. https://portal.example. */
  readonly publicUrl: string;
  /** Null when no mail transport is configured. */
  readonly mail: { readonly from: string; readonly smtpLoopback: boolean } | null;
  readonly onCallEmail: string | null;
  /** Helpdesk adapters explicitly enabled for this environment. */
  readonly helpdeskAdapters: readonly HelpdeskAdapterName[];
  readonly connectwiseBaseUrl: string | null;
  readonly graphEnabled: boolean;
  readonly scanner: ScannerMode;
  readonly clamavUrl: string | null;
  /** Origin of the Storage service, or null when attachments are not served by this worker. */
  readonly storageUrl: string | null;
  readonly batchSize: number;
  readonly timeBudgetMs: number;
  readonly jobTimeoutMs: number;
  readonly leaseSeconds: number;
}

/**
 * What the entry points need to open connections. Kept apart from `WorkerConfig` so the
 * core never holds a connection string or a key it could log or forward by mistake.
 */
export interface WorkerConnections {
  readonly databaseUrl: string;
  readonly databaseLoopback: boolean;
  /** Optional PEM bundle that signs the database server certificate. */
  readonly databaseCa: string | null;
  readonly smtpUrl: string | null;
  /** Used for Storage object operations on the private bucket and for nothing else. */
  readonly storageServiceKey: string | null;
}

export interface ParsedWorkerConfig {
  readonly config: WorkerConfig;
  readonly connections: WorkerConnections;
}

const EMAIL = /^[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9-]{1,63}(\.[A-Za-z0-9-]{1,63})+$/;

/** Hosts of public file-scanning services. Employee documents must never be sent to one. */
const PUBLIC_SCANNING_HOSTS = [
  'virustotal.com',
  'hybrid-analysis.com',
  'metadefender.opswat.com',
  'opswat.com',
  'jotti.org',
  'virscan.org',
  'any.run',
  'joesandbox.com',
  'filescan.io',
  'kaspersky.com',
];

export function isLoopbackHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  return host === 'localhost' || host === '::1' || /^127(\.[0-9]{1,3}){3}$/.test(host);
}

export function isPlainEmail(value: string): boolean {
  return value.length <= 254 && EMAIL.test(value);
}

function optional(env: Env, name: string): string | null {
  const value = env[name];
  if (value === undefined) return null;
  const trimmed = value.trim();
  return trimmed === '' ? null : trimmed;
}

function required(env: Env, name: string): string {
  const value = optional(env, name);
  if (value === null) throw new ConfigError(name, 'is not set');
  return value;
}

function oneOf<T extends string>(env: Env, name: string, allowed: readonly T[], fallback: T | null): T {
  const value = optional(env, name);
  if (value === null) {
    if (fallback === null) throw new ConfigError(name, 'is not set');
    return fallback;
  }
  if (!(allowed as readonly string[]).includes(value)) {
    throw new ConfigError(name, `must be one of: ${allowed.join(', ')}`);
  }
  return value as T;
}

function integer(env: Env, name: string, fallback: number, min: number, max: number): number {
  const raw = optional(env, name);
  if (raw === null) return fallback;
  if (!/^[0-9]{1,9}$/.test(raw)) throw new ConfigError(name, 'must be a whole number');
  const value = Number(raw);
  if (value < min || value > max) throw new ConfigError(name, `must be between ${min} and ${max}`);
  return value;
}

function parseUrl(name: string, raw: string): URL {
  try {
    return new URL(raw);
  } catch {
    throw new ConfigError(name, 'is not a valid URL');
  }
}

/** An https URL. Plain http is accepted only for a loopback host in local mode. */
function serviceUrl(name: string, raw: string, local: boolean): URL {
  const url = parseUrl(name, raw);
  const loopback = isLoopbackHost(url.hostname);
  if (url.protocol !== 'https:' && !(local && loopback && url.protocol === 'http:')) {
    throw new ConfigError(name, 'must use https');
  }
  if (url.username !== '' || url.password !== '') throw new ConfigError(name, 'must not contain credentials');
  if (url.search !== '' || url.hash !== '') throw new ConfigError(name, 'must not contain a query or fragment');
  return url;
}

function origin(name: string, raw: string, local: boolean): string {
  const url = serviceUrl(name, raw, local);
  if (url.pathname !== '/' && url.pathname !== '') throw new ConfigError(name, 'must be an origin without a path');
  return url.origin;
}

function email(env: Env, name: string, production: boolean): string | null {
  const value = optional(env, name);
  if (value === null) return null;
  if (!isPlainEmail(value)) throw new ConfigError(name, 'must be one plain email address');
  if (production && /\.(example|test|invalid|localhost)$/i.test(value)) {
    // The local default must never be carried into production by a copied environment file.
    throw new ConfigError(name, 'must not be a reserved test address in production');
  }
  return value.toLowerCase();
}

function adapterList(env: Env, mode: OutboundMode): HelpdeskAdapterName[] {
  const raw = optional(env, 'PORTAL_HELPDESK_ADAPTERS');
  // Mock mode has exactly one helpdesk. Live mode enables nothing until it is listed.
  if (raw === null) return mode === 'mock' ? ['mock'] : [];
  const out: HelpdeskAdapterName[] = [];
  for (const part of raw.split(',')) {
    const name = part.trim();
    if (!(HELPDESK_ADAPTER_NAMES as readonly string[]).includes(name)) {
      throw new ConfigError('PORTAL_HELPDESK_ADAPTERS', `must be a list of: ${HELPDESK_ADAPTER_NAMES.join(', ')}`);
    }
    if (!out.includes(name as HelpdeskAdapterName)) out.push(name as HelpdeskAdapterName);
  }
  return out;
}

export function parseWorkerConfig(env: Env): ParsedWorkerConfig {
  const mode = oneOf<PortalEnv>(env, 'PORTAL_ENV', ['local', 'staging', 'production'], null);
  const local = mode === 'local';

  const outboundMode = oneOf<OutboundMode>(env, 'PORTAL_OUTBOUND_MODE', ['mock', 'live'], 'mock');
  if (outboundMode === 'live' && local) {
    // The local stack never talks to a real helpdesk, mailbox or vendor.
    throw new ConfigError('PORTAL_OUTBOUND_MODE', 'must be mock when PORTAL_ENV is local');
  }

  const publicUrl = origin('PORTAL_PUBLIC_URL', required(env, 'PORTAL_PUBLIC_URL'), local);
  if (isLoopbackHost(new URL(publicUrl).hostname) !== local) {
    throw new ConfigError('PORTAL_PUBLIC_URL', local ? 'must be a loopback origin in local mode' : 'must not be a loopback origin outside local mode');
  }

  // Database: the restricted worker login only, never an administrative one.
  const databaseUrl = required(env, 'WORKER_DATABASE_URL');
  const db = parseUrl('WORKER_DATABASE_URL', databaseUrl);
  if (db.protocol !== 'postgres:' && db.protocol !== 'postgresql:') {
    throw new ConfigError('WORKER_DATABASE_URL', 'must be a postgres connection string');
  }
  let dbUser: string;
  try {
    dbUser = decodeURIComponent(db.username);
  } catch {
    throw new ConfigError('WORKER_DATABASE_URL', 'is not a valid connection string');
  }
  if (dbUser.split('.')[0] !== 'portal_worker') {
    throw new ConfigError('WORKER_DATABASE_URL', 'must connect as the portal_worker role');
  }
  const databaseLoopback = isLoopbackHost(db.hostname);
  if (databaseLoopback !== local) {
    throw new ConfigError('WORKER_DATABASE_URL', local ? 'must be the local database in local mode' : 'must not be a loopback database outside local mode');
  }
  const databaseCa = optional(env, 'WORKER_DATABASE_CA');
  if (databaseCa !== null && !databaseCa.includes('-----BEGIN CERTIFICATE-----')) {
    throw new ConfigError('WORKER_DATABASE_CA', 'must be a PEM certificate bundle');
  }

  // Mail.
  const smtpUrl = optional(env, 'SMTP_URL');
  const mailFrom = email(env, 'MAIL_FROM', mode === 'production');
  let mail: WorkerConfig['mail'] = null;
  if (smtpUrl !== null) {
    const smtp = parseUrl('SMTP_URL', smtpUrl);
    if ((smtp.protocol !== 'smtp:' && smtp.protocol !== 'smtps:') || smtp.hostname === '') {
      throw new ConfigError('SMTP_URL', 'must be an smtp:// or smtps:// URL');
    }
    if (mailFrom === null) throw new ConfigError('MAIL_FROM', 'is required when SMTP_URL is set');
    mail = { from: mailFrom, smtpLoopback: isLoopbackHost(smtp.hostname) };
  } else if (outboundMode === 'live') {
    // Urgent alerts leave by mail: live delivery without a transport would silently drop them.
    throw new ConfigError('SMTP_URL', 'is required when PORTAL_OUTBOUND_MODE is live');
  }
  const onCallEmail = email(env, 'ONCALL_EMAIL', mode === 'production');

  // Helpdesk adapters.
  const helpdeskAdapters = adapterList(env, outboundMode);
  const connectwiseRaw = optional(env, 'CONNECTWISE_BASE_URL');
  let connectwiseBaseUrl: string | null = null;
  if (connectwiseRaw !== null) {
    const url = serviceUrl('CONNECTWISE_BASE_URL', connectwiseRaw, local);
    const path = url.pathname.replace(/\/+$/, '');
    if (!path.endsWith('/apis/3.0')) throw new ConfigError('CONNECTWISE_BASE_URL', 'must be the REST base ending in /apis/3.0');
    connectwiseBaseUrl = url.origin + path;
  }
  if (helpdeskAdapters.includes('connectwise') && connectwiseBaseUrl === null) {
    throw new ConfigError('CONNECTWISE_BASE_URL', 'is required when PORTAL_HELPDESK_ADAPTERS lists connectwise');
  }
  if (helpdeskAdapters.includes('email') && mail === null) {
    throw new ConfigError('SMTP_URL', 'is required when PORTAL_HELPDESK_ADAPTERS lists email');
  }

  const graphEnabled = oneOf(env, 'GRAPH_SYNC_ENABLED', ['true', 'false'], 'false') === 'true';

  // Storage and scanning.
  const storageRaw = optional(env, 'SUPABASE_URL');
  const storageServiceKey = optional(env, 'SUPABASE_SERVICE_ROLE_KEY');
  let storageUrl: string | null = null;
  if (storageRaw !== null && storageServiceKey !== null) {
    storageUrl = origin('SUPABASE_URL', storageRaw, local);
    if (local && !isLoopbackHost(new URL(storageUrl).hostname)) {
      // A developer machine must never point at a deployed project.
      throw new ConfigError('SUPABASE_URL', 'must be the local stack in local mode');
    }
    if (/\s/.test(storageServiceKey)) throw new ConfigError('SUPABASE_SERVICE_ROLE_KEY', 'is malformed');
  }
  const scanner = oneOf<ScannerMode>(env, 'PORTAL_SCANNER', ['none', 'mock', 'clamav'], 'none');
  if (scanner === 'mock' && !local) {
    // The simulated scanner recognises one test string. It is never a control outside a developer machine.
    throw new ConfigError('PORTAL_SCANNER', 'may be mock only when PORTAL_ENV is local');
  }
  if (scanner !== 'none' && storageUrl === null) {
    throw new ConfigError(storageRaw === null ? 'SUPABASE_URL' : 'SUPABASE_SERVICE_ROLE_KEY', 'is required when PORTAL_SCANNER is not none');
  }
  let clamavUrl: string | null = null;
  const clamavRaw = optional(env, 'CLAMAV_SCAN_URL');
  if (clamavRaw !== null) {
    const url = serviceUrl('CLAMAV_SCAN_URL', clamavRaw, local);
    const host = url.hostname.toLowerCase();
    if (PUBLIC_SCANNING_HOSTS.some((h) => host === h || host.endsWith(`.${h}`))) {
      throw new ConfigError('CLAMAV_SCAN_URL', 'must be a scanning service operated by IC Technology, not a public one');
    }
    clamavUrl = url.origin + url.pathname;
  }
  if (scanner === 'clamav' && clamavUrl === null) {
    throw new ConfigError('CLAMAV_SCAN_URL', 'is required when PORTAL_SCANNER is clamav');
  }

  const batchSize = integer(env, 'WORKER_BATCH_SIZE', 10, 1, 50);
  const timeBudgetMs = integer(env, 'WORKER_TIME_BUDGET_MS', 20_000, 1_000, 120_000);
  const jobTimeoutMs = integer(env, 'WORKER_JOB_TIMEOUT_MS', 10_000, 50, 60_000);
  if (jobTimeoutMs > timeBudgetMs) {
    // A job is only started when its full time still fits in the run.
    throw new ConfigError('WORKER_JOB_TIMEOUT_MS', 'must not exceed WORKER_TIME_BUDGET_MS');
  }
  // A claimed job is started at once, so the lease only has to outlast one job and its report.
  const leaseSeconds = Math.min(600, Math.max(60, Math.ceil(jobTimeoutMs / 1000) + 45));

  return {
    config: {
      env: mode,
      outboundMode,
      publicUrl,
      mail,
      onCallEmail,
      helpdeskAdapters,
      connectwiseBaseUrl,
      graphEnabled,
      scanner,
      clamavUrl,
      storageUrl,
      batchSize,
      timeBudgetMs,
      jobTimeoutMs,
      leaseSeconds,
    },
    connections: { databaseUrl, databaseLoopback, databaseCa, smtpUrl, storageServiceKey: storageUrl === null ? null : storageServiceKey },
  };
}

/** The bearer secret the scheduler presents. Too short a value stops the function from running. */
export function parseSharedSecret(env: Env): string {
  const value = env.WORKER_SHARED_SECRET;
  if (value === undefined || value === '') throw new ConfigError('WORKER_SHARED_SECRET', 'is not set');
  if (value.length < 32) throw new ConfigError('WORKER_SHARED_SECRET', 'must be at least 32 characters');
  if (value.length > 512 || !/^[\x21-\x7e]+$/.test(value)) {
    throw new ConfigError('WORKER_SHARED_SECRET', 'must be printable characters without spaces');
  }
  return value;
}
