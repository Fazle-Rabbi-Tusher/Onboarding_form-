// Secrets by reference.
//
// Company configuration only ever names a credential (`secretRef`). The credential itself
// lives in the worker's environment as PORTAL_SECRET_<REF> and is read at the moment of the
// call, so a rotated value is picked up without a redeploy of the mapping and nothing is
// cached. Values never leave this module except to the adapter that uses them.
import { type SecretSource } from './types.ts';

export const SECRET_PREFIX = 'PORTAL_SECRET_';

/** The shape the database accepts for a reference name. */
const REF_NAME = /^[A-Z][A-Z0-9_]{2,60}$/;

/** A view of an environment object that exposes only the PORTAL_SECRET_* entries. */
export function envSecretSource(env: Readonly<Record<string, string | undefined>>): SecretSource {
  return {
    get: (name) => (name.startsWith(SECRET_PREFIX) ? env[name] : undefined),
    names: () => Object.keys(env).filter((name) => name.startsWith(SECRET_PREFIX)),
  };
}

/** Upper-cased, with anything that is not a letter or digit turned into an underscore. */
export function normaliseSecretRef(ref: string): string {
  return ref.toUpperCase().replace(/[^A-Z0-9]/g, '_');
}

export function secretEnvName(ref: string): string {
  return SECRET_PREFIX + normaliseSecretRef(ref);
}

export type SecretLookup =
  | { readonly ok: true; readonly value: string }
  | { readonly ok: false; readonly errorCode: 'secret_missing' };

export function resolveSecret(source: SecretSource, ref: string | null | undefined): SecretLookup {
  if (typeof ref !== 'string' || ref.trim() === '') return { ok: false, errorCode: 'secret_missing' };
  const value = source.get(secretEnvName(ref));
  if (value === undefined || value.trim() === '') return { ok: false, errorCode: 'secret_missing' };
  return { ok: true, value };
}

/** Names (never values) of the references this worker holds, for the capability report. */
export function configuredSecretRefs(source: SecretSource): string[] {
  const out = new Set<string>();
  for (const name of source.names()) {
    if (!name.startsWith(SECRET_PREFIX)) continue;
    const ref = name.slice(SECRET_PREFIX.length);
    const value = source.get(name);
    if (REF_NAME.test(ref) && value !== undefined && value.trim() !== '') out.add(ref);
  }
  return [...out].sort().slice(0, 200);
}

/**
 * Structured credentials are stored as one JSON object. Returns the named string fields,
 * or null when the value is not such an object or a field is missing or empty.
 */
export function parseSecretFields<K extends string>(value: string, fields: readonly K[]): Record<K, string> | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null;
  const out = {} as Record<K, string>;
  for (const field of fields) {
    const v = (parsed as Record<string, unknown>)[field];
    if (typeof v !== 'string' || v === '' || /[\r\n]/.test(v)) return null;
    out[field] = v;
  }
  return out;
}
