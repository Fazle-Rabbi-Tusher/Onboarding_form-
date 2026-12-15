import { describe, expect, it } from 'vitest';
import {
  configuredSecretRefs,
  envSecretSource,
  normaliseSecretRef,
  parseSecretFields,
  resolveSecret,
  secretEnvName,
} from '../../supabase/functions/_shared/worker/secrets.ts';

describe('secrets by reference', () => {
  it('maps a reference to its environment name', () => {
    expect(secretEnvName('CW_ACACIA')).toBe('PORTAL_SECRET_CW_ACACIA');
    expect(secretEnvName('cw-acacia.prod')).toBe('PORTAL_SECRET_CW_ACACIA_PROD');
    expect(normaliseSecretRef('graph tenant/1')).toBe('GRAPH_TENANT_1');
  });

  it('reads the value at the moment of the call', () => {
    const env: Record<string, string | undefined> = {};
    const source = envSecretSource(env);
    expect(resolveSecret(source, 'CW_ACACIA')).toEqual({ ok: false, errorCode: 'secret_missing' });
    env.PORTAL_SECRET_CW_ACACIA = 'first';
    expect(resolveSecret(source, 'CW_ACACIA')).toEqual({ ok: true, value: 'first' });
    env.PORTAL_SECRET_CW_ACACIA = 'rotated';
    expect(resolveSecret(source, 'CW_ACACIA')).toEqual({ ok: true, value: 'rotated' });
  });

  it('treats a missing, empty or unnamed secret as a definite failure before any send', () => {
    const source = envSecretSource({ PORTAL_SECRET_EMPTY: '   ' });
    expect(resolveSecret(source, 'EMPTY')).toEqual({ ok: false, errorCode: 'secret_missing' });
    expect(resolveSecret(source, 'ABSENT')).toEqual({ ok: false, errorCode: 'secret_missing' });
    expect(resolveSecret(source, null)).toEqual({ ok: false, errorCode: 'secret_missing' });
    expect(resolveSecret(source, '')).toEqual({ ok: false, errorCode: 'secret_missing' });
  });

  it('can only ever read PORTAL_SECRET_* from the environment', () => {
    const source = envSecretSource({
      PORTAL_SECRET_CW_ACACIA: 'value',
      WORKER_DATABASE_URL: 'postgresql://not-for-adapters',
      SUPABASE_SERVICE_ROLE_KEY: 'not-for-adapters',
    });
    expect(source.get('WORKER_DATABASE_URL')).toBeUndefined();
    expect(source.get('SUPABASE_SERVICE_ROLE_KEY')).toBeUndefined();
    expect(source.names()).toEqual(['PORTAL_SECRET_CW_ACACIA']);
    // A reference cannot be bent into another variable's name.
    expect(resolveSecret(source, '../WORKER_DATABASE_URL')).toEqual({ ok: false, errorCode: 'secret_missing' });
  });

  it('reports the names it holds and never a value', () => {
    const source = envSecretSource({
      PORTAL_SECRET_CW_ACACIA: '{"privateKey":"do-not-report"}',
      PORTAL_SECRET_GRAPH_BANKSIA: 'do-not-report-either',
      PORTAL_SECRET_BLANK: '',
      PORTAL_SECRET_lowercase: 'ignored: not a valid reference name',
      PORTAL_SECRET_X: 'ignored: too short',
      UNRELATED: 'ignored',
    });
    const names = configuredSecretRefs(source);
    expect(names).toEqual(['CW_ACACIA', 'GRAPH_BANKSIA']);
    expect(JSON.stringify(names)).not.toContain('do-not-report');
  });

  it('parses a structured secret and refuses anything incomplete', () => {
    expect(parseSecretFields('{"clientId":"a","clientSecret":"b"}', ['clientId', 'clientSecret'] as const)).toEqual({ clientId: 'a', clientSecret: 'b' });
    expect(parseSecretFields('{"clientId":"a"}', ['clientId', 'clientSecret'] as const)).toBeNull();
    expect(parseSecretFields('{"clientId":"a","clientSecret":""}', ['clientId', 'clientSecret'] as const)).toBeNull();
    expect(parseSecretFields('{"clientId":"a","clientSecret":5}', ['clientId', 'clientSecret'] as const)).toBeNull();
    expect(parseSecretFields('{"clientId":"a","clientSecret":"b\\r\\nX-Injected: 1"}', ['clientId', 'clientSecret'] as const)).toBeNull();
    expect(parseSecretFields('not json', ['clientId'] as const)).toBeNull();
    expect(parseSecretFields('["a"]', ['clientId'] as const)).toBeNull();
  });
});
