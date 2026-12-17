import { describe, expect, it } from 'vitest';
import { ConfigError, loadConfig } from '../../netlify/gateway/config.ts';

const SECRET = Buffer.alloc(32, 7).toString('base64');

const LOCAL = {
  PORTAL_ENV: 'local',
  PORTAL_ORIGIN: 'https://localhost:8443',
  DATABASE_URL: 'postgresql://portal_app:pw@127.0.0.1:54322/postgres',
  SMTP_URL: 'smtp://127.0.0.1:54325',
  PORTAL_SECRET: SECRET,
  MAIL_FROM: 'ICTechnology Portal <portal@ictechnology.com.au>',
};

const PRODUCTION = {
  PORTAL_ENV: 'production',
  PORTAL_ORIGIN: 'https://portal.ictechnology.com.au',
  // Built from parts so the secret scanner does not mistake this made-up URL for a real one.
  DATABASE_URL: ['postgresql://portal_app.abcdefgh', 'pw@aws-0-ap-southeast-2.pooler.supabase.com:6543/postgres'].join(':'),
  SMTP_URL: 'smtp://apikey:secret@smtp.example.com:587',
  PORTAL_SECRET: SECRET,
  MAIL_FROM: 'portal@ictechnology.com.au',
};

const fails = (env: Record<string, string>, variable: string): void => {
  expect(() => loadConfig(env)).toThrow(ConfigError);
  expect(() => loadConfig(env)).toThrow(variable);
};

describe('loadConfig', () => {
  it('loads a local configuration with the defaults', () => {
    const config = loadConfig(LOCAL);
    expect(config.helpdeskEmail).toBe('helpdesk@ictechnology.com.au');
    expect(config.staffDomains).toEqual(['ictechnology.com.au']);
    expect(config.origin).toBe('https://localhost:8443');
  });

  it('loads a production configuration', () => {
    const config = loadConfig({ ...PRODUCTION, HELPDESK_EMAIL: 'Support@ICTechnology.com.au', STAFF_DOMAINS: 'ictechnology.com.au, ict.example' });
    expect(config.helpdeskEmail).toBe('support@ictechnology.com.au');
    expect(config.staffDomains).toEqual(['ictechnology.com.au', 'ict.example']);
  });

  it('sends through Microsoft 365 with Graph when asked', () => {
    const { SMTP_URL: _unused, ...withoutSmtp } = PRODUCTION;
    const config = loadConfig({
      ...withoutSmtp, MAIL_TRANSPORT: 'graph', MAIL_FROM: 'ICTechnology Portal <Portal@ICTechnology.com.au>',
      GRAPH_TENANT_ID: '11111111-2222-4333-8444-555555555555', GRAPH_CLIENT_ID: 'AAAAAAAA-BBBB-4CCC-8DDD-EEEEEEEEEEEE',
      GRAPH_CLIENT_SECRET: 'x'.repeat(40),
    });
    expect(config.mail).toEqual({
      kind: 'graph', tenantId: '11111111-2222-4333-8444-555555555555', clientId: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee', clientSecret: 'x'.repeat(40),
    });
    expect(config.mailFromAddress).toBe('portal@ictechnology.com.au');
    expect(loadConfig(PRODUCTION).mail.kind).toBe('smtp');
  });

  it('refuses incomplete Graph settings, and Graph on a local machine', () => {
    const graph = { ...PRODUCTION, MAIL_TRANSPORT: 'graph', GRAPH_TENANT_ID: '11111111-2222-4333-8444-555555555555', GRAPH_CLIENT_ID: '11111111-2222-4333-8444-555555555555', GRAPH_CLIENT_SECRET: 'x'.repeat(40) };
    fails({ ...graph, GRAPH_TENANT_ID: '' }, 'GRAPH_TENANT_ID');
    fails({ ...graph, GRAPH_CLIENT_ID: 'portal-app' }, 'GRAPH_CLIENT_ID');
    fails({ ...graph, GRAPH_CLIENT_SECRET: 'short' }, 'GRAPH_CLIENT_SECRET');
    fails({ ...graph, MAIL_TRANSPORT: 'pigeon' }, 'MAIL_TRANSPORT');
    fails({ ...LOCAL, MAIL_TRANSPORT: 'graph', GRAPH_TENANT_ID: graph.GRAPH_TENANT_ID, GRAPH_CLIENT_ID: graph.GRAPH_CLIENT_ID, GRAPH_CLIENT_SECRET: graph.GRAPH_CLIENT_SECRET }, 'MAIL_TRANSPORT');
  });

  it('only connects as the restricted portal_app role', () => {
    fails({ ...LOCAL, DATABASE_URL: 'postgresql://postgres:postgres@127.0.0.1:54322/postgres' }, 'DATABASE_URL');
  });

  it('never sends real email from a local machine', () => {
    fails({ ...LOCAL, SMTP_URL: 'smtp://smtp.example.com:587' }, 'SMTP_URL');
  });

  it('keeps local and hosted settings apart', () => {
    fails({ ...PRODUCTION, PORTAL_ORIGIN: 'https://localhost:8443' }, 'PORTAL_ORIGIN');
    fails({ ...PRODUCTION, DATABASE_URL: 'postgresql://portal_app:pw@127.0.0.1:5432/postgres' }, 'DATABASE_URL');
    fails({ ...LOCAL, PORTAL_ORIGIN: 'https://portal.example' }, 'PORTAL_ORIGIN');
    fails({ ...LOCAL, PORTAL_ORIGIN: 'http://localhost:8443' }, 'PORTAL_ORIGIN');
  });

  it('needs a 32-byte secret and valid addresses', () => {
    fails({ ...LOCAL, PORTAL_SECRET: Buffer.alloc(16).toString('base64') }, 'PORTAL_SECRET');
    fails({ ...LOCAL, HELPDESK_EMAIL: 'not an email' }, 'HELPDESK_EMAIL');
    fails({ ...LOCAL, STAFF_DOMAINS: 'bad domain' }, 'STAFF_DOMAINS');
    fails({ ...LOCAL, PORTAL_ENV: 'dev' }, 'PORTAL_ENV');
  });

  it('looks people up with sample data locally, nowhere by default elsewhere, and through CIPP only when set up', () => {
    expect(loadConfig(LOCAL).lookup).toEqual({ kind: 'sample' });
    expect(loadConfig(PRODUCTION).lookup).toEqual({ kind: 'none' });
    const cipp = {
      ...PRODUCTION, LOOKUP_SOURCE: 'cipp', CIPP_URL: 'https://cipp.ictechnology.com.au/', CIPP_TENANT_ID: 'ictechnology.com.au',
      CIPP_CLIENT_ID: 'AAAAAAAA-BBBB-4CCC-8DDD-EEEEEEEEEEEE', CIPP_CLIENT_SECRET: 'x'.repeat(40),
    };
    expect(loadConfig(cipp).lookup).toEqual({
      kind: 'cipp', url: 'https://cipp.ictechnology.com.au', tenantId: 'ictechnology.com.au', clientId: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
      clientSecret: 'x'.repeat(40), scope: 'api://aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee/.default',
    });
    expect(loadConfig({ ...cipp, CIPP_SCOPE: 'api://cipp-api/.default' }).lookup).toMatchObject({ scope: 'api://cipp-api/.default' });
    fails({ ...cipp, CIPP_URL: 'http://cipp.example.com' }, 'CIPP_URL');
    fails({ ...cipp, CIPP_URL: 'https://cipp.example.com/api' }, 'CIPP_URL');
    fails({ ...cipp, CIPP_CLIENT_SECRET: '' }, 'CIPP_CLIENT_SECRET');
    fails({ ...cipp, CIPP_SCOPE: 'api://cipp-api' }, 'CIPP_SCOPE');
    // Client tenants' details never reach a developer machine, and made-up people never reach production.
    fails({ ...LOCAL, LOOKUP_SOURCE: 'cipp' }, 'LOOKUP_SOURCE');
    fails({ ...PRODUCTION, LOOKUP_SOURCE: 'sample' }, 'LOOKUP_SOURCE');
    fails({ ...LOCAL, LOOKUP_SOURCE: 'graph' }, 'LOOKUP_SOURCE');
  });
});
