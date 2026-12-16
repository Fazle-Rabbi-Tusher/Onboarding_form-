// Typed, fail-safe configuration. Anything missing or malformed stops the API from serving
// at all: it never runs half-configured, and it never echoes a value.

export type PortalEnv = 'local' | 'staging' | 'production';

/** How outgoing email leaves: an SMTP server, or Microsoft 365 through Microsoft Graph. */
export type MailTransport =
  | { kind: 'smtp'; url: string }
  | { kind: 'graph'; tenantId: string; clientId: string; clientSecret: string };

export interface GatewayConfig {
  env: PortalEnv;
  /** The single origin the portal is served from, e.g. https://portal.ictechnology.com.au. */
  origin: string;
  databaseUrl: string;
  /** 32 random bytes: keys the sign-in code hashes and the request-forgery tokens. */
  secret: Buffer;
  mail: MailTransport;
  /** Sender as written in MAIL_FROM, which may include a display name. */
  mailFrom: string;
  /** The bare sender address: for Graph, the mailbox that sends. */
  mailFromAddress: string;
  /** Where every request is emailed. */
  helpdeskEmail: string;
  /** Email domains whose people are IC Technology staff (the admin screens). */
  staffDomains: string[];
  /** Header that carries the client address when the platform does not supply it directly. */
  clientIpHeader: string | null;
}

export class ConfigError extends Error {
  constructor(variable: string, problem: string) {
    super(`Configuration error: ${variable} ${problem}`);
    this.name = 'ConfigError';
  }
}

type Env = Record<string, string | undefined>;

const LOOPBACK = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);
const DOMAIN = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/;
const EMAIL = /^[^\s@]{1,64}@[a-z0-9.-]{1,190}\.[a-z]{2,24}$/;
const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function required(env: Env, name: string): string {
  const value = env[name];
  if (value === undefined || value.trim() === '') throw new ConfigError(name, 'is not set');
  return value.trim();
}

function url(env: Env, name: string, protocols: string[]): URL {
  let parsed: URL;
  try {
    parsed = new URL(required(env, name));
  } catch {
    throw new ConfigError(name, 'is not a valid URL');
  }
  if (!protocols.includes(parsed.protocol)) throw new ConfigError(name, `must use ${protocols.join(' or ')}`);
  return parsed;
}

export function loadConfig(env: Env): GatewayConfig {
  const mode = required(env, 'PORTAL_ENV');
  if (mode !== 'local' && mode !== 'staging' && mode !== 'production') {
    throw new ConfigError('PORTAL_ENV', 'must be local, staging or production');
  }
  const local = mode === 'local';

  const origin = url(env, 'PORTAL_ORIGIN', ['https:']);
  if (origin.pathname !== '/' || origin.search || origin.hash) throw new ConfigError('PORTAL_ORIGIN', 'must be an origin without a path');
  if (local !== LOOPBACK.has(origin.hostname)) {
    throw new ConfigError('PORTAL_ORIGIN', local ? 'must be a loopback origin in local mode' : 'must not be a loopback origin outside local mode');
  }

  const db = url(env, 'DATABASE_URL', ['postgres:', 'postgresql:']);
  if (decodeURIComponent(db.username).split('.')[0] !== 'portal_app') {
    // No admin database password in the application: only the restricted portal_app role.
    throw new ConfigError('DATABASE_URL', 'must connect as the portal_app role');
  }
  if (local !== LOOPBACK.has(db.hostname)) {
    throw new ConfigError('DATABASE_URL', local ? 'must be the local database in local mode' : 'must not be a loopback database outside local mode');
  }

  const transport = (env.MAIL_TRANSPORT?.trim().toLowerCase() || 'smtp');
  let mail: MailTransport;
  if (transport === 'smtp') {
    const smtp = url(env, 'SMTP_URL', ['smtp:', 'smtps:']);
    if (local && !LOOPBACK.has(smtp.hostname)) {
      // A developer machine only ever sends to the local mail catcher.
      throw new ConfigError('SMTP_URL', 'must be the local mail catcher in local mode');
    }
    mail = { kind: 'smtp', url: smtp.toString() };
  } else if (transport === 'graph') {
    // Sending through Microsoft 365 is real email, so never from a developer machine.
    if (local) throw new ConfigError('MAIL_TRANSPORT', 'must be smtp (the local mail catcher) in local mode');
    const tenantId = required(env, 'GRAPH_TENANT_ID').toLowerCase();
    if (!GUID.test(tenantId) && !DOMAIN.test(tenantId)) throw new ConfigError('GRAPH_TENANT_ID', 'must be the directory (tenant) ID');
    const clientId = required(env, 'GRAPH_CLIENT_ID').toLowerCase();
    if (!GUID.test(clientId)) throw new ConfigError('GRAPH_CLIENT_ID', 'must be the application (client) ID');
    const clientSecret = required(env, 'GRAPH_CLIENT_SECRET');
    if (clientSecret.length < 16) throw new ConfigError('GRAPH_CLIENT_SECRET', 'is too short to be a client secret');
    mail = { kind: 'graph', tenantId, clientId, clientSecret };
  } else {
    throw new ConfigError('MAIL_TRANSPORT', 'must be smtp or graph');
  }

  const secret = Buffer.from(required(env, 'PORTAL_SECRET'), 'base64');
  if (secret.length !== 32) throw new ConfigError('PORTAL_SECRET', 'must be 32 random bytes, base64 encoded');

  const mailFrom = required(env, 'MAIL_FROM');
  const mailFromAddress = mailFrom.replace(/^.*<([^>]+)>$/, '$1').trim().toLowerCase();
  if (!EMAIL.test(mailFromAddress)) throw new ConfigError('MAIL_FROM', 'is not an email address');

  const helpdeskEmail = (env.HELPDESK_EMAIL?.trim() || 'helpdesk@ictechnology.com.au').toLowerCase();
  if (!EMAIL.test(helpdeskEmail)) throw new ConfigError('HELPDESK_EMAIL', 'is not an email address');

  const staffDomains = (env.STAFF_DOMAINS?.trim() || 'ictechnology.com.au')
    .split(',').map((item) => item.trim().toLowerCase()).filter(Boolean);
  if (staffDomains.length === 0 || staffDomains.some((item) => !DOMAIN.test(item))) {
    throw new ConfigError('STAFF_DOMAINS', 'must be a comma-separated list of domains');
  }

  const header = env.PORTAL_CLIENT_IP_HEADER?.trim().toLowerCase() || null;
  if (header !== null && !/^[a-z0-9-]{1,64}$/.test(header)) throw new ConfigError('PORTAL_CLIENT_IP_HEADER', 'is not a valid header name');

  return {
    env: mode,
    origin: origin.origin,
    databaseUrl: db.toString(),
    secret,
    mail,
    mailFrom,
    mailFromAddress,
    helpdeskEmail,
    staffDomains,
    clientIpHeader: header,
  };
}
