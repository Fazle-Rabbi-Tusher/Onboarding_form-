// Static release gate: every PL/pgSQL function is checked by plpgsql_check, and the
// database's own structural invariants (forced RLS, no table grants, definer rules) hold.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { closePool, one, sql } from '../helpers/db.ts';

afterAll(closePool);

// The checker is a test-only tool: it is installed here, never by a migration.
beforeAll(async () => {
  await sql('create extension if not exists plpgsql_check with schema extensions');
});

const SCHEMAS = ['api', 'gateway_api', 'worker_api', 'portal_private', 'portal'];

describe('A22 static gate: plpgsql_check over every PL/pgSQL function', () => {
  it('has the checker installed', async () => {
    const version = await one<string | null>("select extversion from pg_extension where extname = 'plpgsql_check'");
    expect(version).toBeTruthy();
  });

  it('finds no error in any ordinary function', async () => {
    const counted = await one<number>(
      `select count(*)::int
         from pg_proc p
         join pg_namespace n on n.oid = p.pronamespace
         join pg_language l on l.oid = p.prolang
        where l.lanname = 'plpgsql' and n.nspname = any($1::text[]) and p.prorettype <> 'trigger'::regtype`,
      [SCHEMAS],
    );
    expect(counted).toBeGreaterThan(150);
    const errors = await sql<{ fn: string; lineno: number | null; message: string }>(
      `select p.oid::regprocedure::text as fn, c.lineno, c.message
         from pg_proc p
         join pg_namespace n on n.oid = p.pronamespace
         join pg_language l on l.oid = p.prolang
         cross join lateral extensions.plpgsql_check_function_tb(
           p.oid, 0, fatal_errors := false, extra_warnings := false, performance_warnings := false) c
        where l.lanname = 'plpgsql' and n.nspname = any($1::text[]) and p.prorettype <> 'trigger'::regtype
          and c.level = 'error'
        order by 1, 2`,
      [SCHEMAS],
    );
    expect(errors).toEqual([]);
  });

  it('finds no error in any trigger function, checked against each table it is attached to', async () => {
    const unattached = await sql<{ fn: string }>(
      `select p.oid::regprocedure::text as fn
         from pg_proc p
         join pg_namespace n on n.oid = p.pronamespace
         join pg_language l on l.oid = p.prolang
        where l.lanname = 'plpgsql' and n.nspname = any($1::text[]) and p.prorettype = 'trigger'::regtype
          and not exists (select 1 from pg_trigger t where t.tgfoid = p.oid and not t.tgisinternal)
        order by 1`,
      [SCHEMAS],
    );
    // A trigger function that is attached to nothing cannot be checked and protects nothing.
    expect(unattached).toEqual([]);
    const attached = await one<number>(
      `select count(*)::int
         from pg_trigger t
         join pg_proc p on p.oid = t.tgfoid
         join pg_namespace n on n.oid = p.pronamespace
         join pg_language l on l.oid = p.prolang
        where not t.tgisinternal and l.lanname = 'plpgsql' and n.nspname = any($1::text[])`,
      [SCHEMAS],
    );
    expect(attached).toBeGreaterThanOrEqual(10);
    const errors = await sql<{ fn: string; rel: string; lineno: number | null; message: string }>(
      `select p.oid::regprocedure::text as fn, t.tgrelid::regclass::text as rel, c.lineno, c.message
         from pg_trigger t
         join pg_proc p on p.oid = t.tgfoid
         join pg_namespace n on n.oid = p.pronamespace
         join pg_language l on l.oid = p.prolang
         cross join lateral extensions.plpgsql_check_function_tb(
           p.oid, t.tgrelid, fatal_errors := false, extra_warnings := false, performance_warnings := false) c
        where not t.tgisinternal and l.lanname = 'plpgsql' and n.nspname = any($1::text[])
          and c.level = 'error'
        order by 1, 2, 3`,
      [SCHEMAS],
    );
    expect(errors).toEqual([]);
  });
});

describe('A04 A05 A22 structural invariants', () => {
  it('assert_invariants reports ok', async () => {
    expect(await one<string>('select portal_private.assert_invariants()')).toBe('ok');
  });

  it('every portal table has row level security enabled and forced', async () => {
    const loose = await sql<{ rel: string }>(
      `select c.oid::regclass::text as rel
         from pg_class c join pg_namespace n on n.oid = c.relnamespace
        where n.nspname in ('portal', 'portal_private') and c.relkind in ('r', 'p')
          and not (c.relrowsecurity and c.relforcerowsecurity)
        order by 1`,
    );
    expect(loose).toEqual([]);
  });

  it('no API, gateway or worker role holds any privilege on a portal table or sequence', async () => {
    const grants = await sql<{ grantee: string; rel: string; privilege_type: string }>(
      `select g.grantee::text, (g.table_schema || '.' || g.table_name) as rel, g.privilege_type::text
         from information_schema.role_table_grants g
        where g.table_schema in ('portal', 'portal_private')
          and g.grantee in ('anon', 'authenticated', 'service_role', 'portal_gateway', 'portal_worker', 'PUBLIC')
        order by 1, 2, 3`,
    );
    expect(grants).toEqual([]);
  });

  it('every entry point is SECURITY DEFINER with an empty search_path', async () => {
    const bad = await sql<{ fn: string }>(
      `select p.oid::regprocedure::text as fn
         from pg_proc p join pg_namespace n on n.oid = p.pronamespace
        where n.nspname in ('api', 'gateway_api', 'worker_api')
          and (not p.prosecdef
               or not exists (select 1 from unnest(coalesce(p.proconfig, '{}'::text[])) cfg
                               where cfg in ('search_path=', 'search_path=""')))
        order by 1`,
    );
    expect(bad).toEqual([]);
  });
});
