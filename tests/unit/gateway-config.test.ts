import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { ConfigError, loadConfig } from '../../netlify/gateway/config.ts';

type Env = Record<string, string | undefined>;

// Every key is generated for the run, so nothing key-shaped lives in the repository.
const key = (): string => randomBytes(32).toString('base64');
const password = (): string => randomBytes(12).toString('hex');

function localEnv(overrides: Env = {}): Env {
  return {
    PORTAL_ENV: 'local',
    PORTAL_ORIGIN: 'https://localhost:8443',
    SUPABASE_URL: 'http://127.0.0.1:54321',
    SUPABASE_ANON_KEY: `anon-${password()}`,
    SUPABASE_SERVICE_ROLE_KEY: `service-${password()}`,
    GATEWAY_DATABASE_URL: ['postgresql://portal_gateway:', password(), '@127.0.0.1:54322/postgres'].join(''),
    SESSION_TOKEN_KEYS: `k1:${key()}`,
    SESSION_TOKEN_KEY_ACTIVE: 'k1',
    CSRF_KEY: key(),
    THROTTLE_PEPPER: key(),
    PORTAL_AUTH_FLOOR_MS: '150',
    ...overrides,
  };
}

function hostedEnv(overrides: Env = {}): Env {
  return localEnv({
    PORTAL_ENV: 'production',
    PORTAL_ORIGIN: 'https://portal.client.example',
    SUPABASE_URL: 'https://project.supabase.example',
    GATEWAY_DATABASE_URL: ['postgresql://portal_gateway.project:', password(), '@db.supabase.example:5432/postgres'].join(''),
    PORTAL_AUTH_FLOOR_MS: undefined,
    ...overrides,
  });
}

/** Runs the loader and returns the error it must throw. */
function refusal(env: Env): ConfigError {
  try {
    loadConfig(env);
  } catch (error) {
    if (error instanceof ConfigError) return error;
    throw error;
  }
  throw new Error('the configuration was accepted');
}

describe('gateway configuration', () => {
  it('accepts a complete local configuration', () => {
    const env = localEnv();
    const config = loadConfig(env);
    expect(config.env).toBe('local');
    expect(config.origin).toBe('https://localhost:8443');
    expect(config.supabaseUrl).toBe('http://127.0.0.1:54321');
    expect(config.activeTokenKey).toBe('k1');
    expect(config.tokenKeys.get('k1')).toHaveLength(32);
    expect(config.csrfKey).toHaveLength(32);
    expect(config.throttlePepper).toHaveLength(32);
    expect(config.clientIpHeader).toBeNull();
    expect(config.authFloorMs).toBe(150);
  });

  it('accepts a hosted configuration with the default floor and a client address header', () => {
    const config = loadConfig(hostedEnv({ PORTAL_CLIENT_IP_HEADER: 'X-Nf-Client-Connection-Ip' }));
    expect(config.env).toBe('production');
    expect(config.authFloorMs).toBe(450);
    expect(config.clientIpHeader).toBe('x-nf-client-connection-ip');
  });

  it('accepts several token key versions for rotation', () => {
    const config = loadConfig(localEnv({ SESSION_TOKEN_KEYS: `k1:${key()}, k2:${key()}`, SESSION_TOKEN_KEY_ACTIVE: 'k2' }));
    expect([...config.tokenKeys.keys()]).toEqual(['k1', 'k2']);
    expect(config.activeTokenKey).toBe('k2');
  });

  it.each([
    ['PORTAL_ENV', { PORTAL_ENV: undefined }],
    ['PORTAL_ENV', { PORTAL_ENV: 'dev' }],
    ['PORTAL_ORIGIN', { PORTAL_ORIGIN: 'http://localhost:8443' }],
    ['PORTAL_ORIGIN', { PORTAL_ORIGIN: 'https://localhost:8443/app' }],
    ['PORTAL_ORIGIN', { PORTAL_ORIGIN: 'https://portal.client.example' }],
    ['PORTAL_ORIGIN', { PORTAL_ORIGIN: 'not a url' }],
    ['SUPABASE_URL', { SUPABASE_URL: 'https://project.supabase.example' }],
    ['SUPABASE_URL', { SUPABASE_URL: 'https://user:pw@127.0.0.1:54321' }],
    ['GATEWAY_DATABASE_URL', { GATEWAY_DATABASE_URL: ['postgresql://postgres:', 'x', '@127.0.0.1:54322/postgres'].join('') }],
    ['GATEWAY_DATABASE_URL', { GATEWAY_DATABASE_URL: ['postgresql://portal_worker:', 'x', '@127.0.0.1:54322/postgres'].join('') }],
    ['GATEWAY_DATABASE_URL', { GATEWAY_DATABASE_URL: ['mysql://portal_gateway:', 'x', '@127.0.0.1/db'].join('') }],
    ['GATEWAY_DATABASE_URL', { GATEWAY_DATABASE_URL: ['postgresql://portal_gateway:', 'x', '@db.example.invalid/postgres'].join('') }],
    ['SESSION_TOKEN_KEYS', { SESSION_TOKEN_KEYS: 'k1' }],
    ['SESSION_TOKEN_KEYS', { SESSION_TOKEN_KEYS: `K1:${randomBytes(32).toString('base64')}` }],
    ['SESSION_TOKEN_KEYS', { SESSION_TOKEN_KEYS: `k1:${randomBytes(16).toString('base64')}` }],
    ['SESSION_TOKEN_KEYS', { SESSION_TOKEN_KEYS: `k1:${randomBytes(32).toString('base64')},k1:${randomBytes(32).toString('base64')}` }],
    ['SESSION_TOKEN_KEY_ACTIVE', { SESSION_TOKEN_KEY_ACTIVE: 'k9' }],
    ['CSRF_KEY', { CSRF_KEY: randomBytes(31).toString('base64') }],
    ['CSRF_KEY', { CSRF_KEY: randomBytes(33).toString('base64') }],
    ['CSRF_KEY', { CSRF_KEY: 'not base64 at all!' }],
    ['THROTTLE_PEPPER', { THROTTLE_PEPPER: '   ' }],
    ['PORTAL_CLIENT_IP_HEADER', { PORTAL_CLIENT_IP_HEADER: 'x-forwarded-for; evil' }],
    ['PORTAL_AUTH_FLOOR_MS', { PORTAL_AUTH_FLOOR_MS: '1.5' }],
    ['PORTAL_AUTH_FLOOR_MS', { PORTAL_AUTH_FLOOR_MS: '5001' }],
    ['PORTAL_AUTH_FLOOR_MS', { PORTAL_AUTH_FLOOR_MS: '-1' }],
  ])('refuses a bad local %s', (variable, overrides) => {
    expect(refusal(localEnv(overrides)).message).toContain(variable);
  });

  it('refuses equal anon and service keys', () => {
    const same = `same-${password()}`;
    expect(refusal(localEnv({ SUPABASE_ANON_KEY: same, SUPABASE_SERVICE_ROLE_KEY: same })).message).toContain('SUPABASE_ANON_KEY');
  });

  it.each([
    ['PORTAL_ORIGIN', { PORTAL_ORIGIN: 'https://localhost:8443' }],
    ['PORTAL_ORIGIN', { PORTAL_ORIGIN: 'http://portal.client.example' }],
    ['SUPABASE_URL', { SUPABASE_URL: 'http://127.0.0.1:54321' }],
    ['SUPABASE_URL', { SUPABASE_URL: 'http://project.supabase.example' }],
    ['GATEWAY_DATABASE_URL', { GATEWAY_DATABASE_URL: ['postgresql://portal_gateway:', 'x', '@127.0.0.1:54322/postgres'].join('') }],
    ['PORTAL_AUTH_FLOOR_MS', { PORTAL_AUTH_FLOOR_MS: '299' }],
  ])('refuses a hosted %s that would only suit a developer machine', (variable, overrides) => {
    expect(refusal(hostedEnv(overrides)).message).toContain(variable);
  });

  it('allows a floor of 300 outside local mode', () => {
    expect(loadConfig(hostedEnv({ PORTAL_AUTH_FLOOR_MS: '300' })).authFloorMs).toBe(300);
  });

  it('names the variable and never repeats its value', () => {
    const secret = `hunter-${password()}`;
    const error = refusal(localEnv({ GATEWAY_DATABASE_URL: ['postgresql://admin:', secret, '@db.example.invalid/postgres'].join('') }));
    expect(error.message).toContain('GATEWAY_DATABASE_URL');
    expect(error.message).not.toContain(secret);
    expect(error.message).not.toContain('db.example.invalid');
    const csrf = refusal(localEnv({ CSRF_KEY: `${secret}==` }));
    expect(csrf.message).not.toContain(secret);
  });
});
