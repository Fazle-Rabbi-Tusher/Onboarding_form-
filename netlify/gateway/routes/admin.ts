// IC Technology staff: companies, their email domains and their licence counts.
import { z } from 'zod';
import { transaction } from '../db.ts';
import { HttpError, notFound } from '../http.ts';
import { defineRoute, type RouteContext } from '../router.ts';
import { companyLicences } from './requests.ts';

const name = z.string().trim().min(1).max(120);
const domain = z.preprocess(
  (value) => (typeof value === 'string' ? value.trim().toLowerCase().replace(/^@/, '') : value),
  z.string().max(190).regex(/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/),
);
const count = z.number().int().min(0).max(1_000_000);
const licenceBody = z.strictObject({ name, total: count, used: count });

function checkDomain(c: RouteContext, value: string): void {
  if (c.config.staffDomains.includes(value)) {
    throw new HttpError(422, 'validation', [{ field: 'domain', code: 'staff_domain' }]);
  }
}

async function companyExists(c: RouteContext, id: string): Promise<void> {
  const rows = await c.db.query('select 1 from portal.companies where id = $1', [id]);
  if (rows.length === 0) throw notFound();
}

export const adminRoutes = [
  defineRoute('GET', '/admin/companies', {
    access: 'staff',
    async handler(c: RouteContext) {
      const rows = await c.db.query<{ id: string; name: string; domains: string[] | null; licences: string; requests: string; created_at: Date; logo_version: string | null }>(
        `select c.id, c.name, c.created_at, (extract(epoch from c.logo_updated_at) * 1000)::bigint::text as logo_version,
                (select array_agg(d.domain order by d.domain) from portal.company_domains d where d.company_id = c.id) as domains,
                (select count(*) from portal.licences l where l.company_id = c.id) as licences,
                (select count(*) from portal.requests r where r.company_id = c.id) as requests
           from portal.companies c order by lower(c.name)`,
      );
      return {
        companies: rows.map((row) => ({
          id: row.id, name: row.name, domains: row.domains ?? [], licenceCount: Number(row.licences), requestCount: Number(row.requests), createdAt: row.created_at, logoVersion: row.logo_version,
        })),
      };
    },
  }),

  defineRoute('POST', '/admin/companies', {
    access: 'staff',
    body: z.strictObject({ name, domains: z.array(domain).max(20) }),
    async handler(c: RouteContext<{ name: string; domains: string[] }>) {
      for (const item of c.body.domains) checkDomain(c, item);
      const id = await transaction(c.config, async (tx) => {
        const [created] = await tx.query<{ id: string }>('insert into portal.companies (name) values ($1) returning id', [c.body.name]);
        for (const item of new Set(c.body.domains)) {
          await tx.query('insert into portal.company_domains (domain, company_id) values ($1, $2)', [item, created?.id]);
        }
        return created?.id as string;
      });
      return { id };
    },
  }),

  defineRoute('GET', '/admin/companies/:id', {
    access: 'staff',
    async handler(c: RouteContext) {
      const id = c.params.id ?? '';
      const [company] = await c.db.query<{ id: string; name: string; logoVersion: string | null }>(
        `select id, name, (extract(epoch from logo_updated_at) * 1000)::bigint::text as "logoVersion" from portal.companies where id = $1`, [id],
      );
      if (!company) throw notFound();
      const domains = await c.db.query<{ domain: string }>('select domain from portal.company_domains where company_id = $1 order by domain', [id]);
      const events = await c.db.query<{ licence_name: string; actor: string; total_before: number | null; total_after: number | null; used_before: number | null; used_after: number | null; note: string | null; at: Date }>(
        `select licence_name, actor, total_before, total_after, used_before, used_after, note, at
           from portal.licence_events where company_id = $1 order by at desc, id desc limit 50`,
        [id],
      );
      return {
        company,
        domains: domains.map((row) => row.domain),
        licences: (await companyLicences(c.db, id)).map((row) => ({ ...row, free: Math.max(0, row.total - row.used) })),
        events: events.map((row) => ({
          licenceName: row.licence_name, actor: row.actor, totalBefore: row.total_before, totalAfter: row.total_after,
          usedBefore: row.used_before, usedAfter: row.used_after, note: row.note, at: row.at,
        })),
      };
    },
  }),

  defineRoute('POST', '/admin/companies/:id', {
    access: 'staff',
    body: z.strictObject({ name }),
    async handler(c: RouteContext<{ name: string }>) {
      const rows = await c.db.query('update portal.companies set name = $2 where id = $1 returning id', [c.params.id, c.body.name]);
      if (rows.length === 0) throw notFound();
      return { ok: true };
    },
  }),

  defineRoute('POST', '/admin/companies/:id/delete', {
    access: 'staff',
    async handler(c: RouteContext) {
      const id = c.params.id ?? '';
      await companyExists(c, id);
      const used = await c.db.query('select 1 from portal.requests where company_id = $1 limit 1', [id]);
      // Requests are kept as a record; a company that has any cannot be deleted.
      if (used.length > 0) throw new HttpError(409, 'has_requests');
      await c.db.query('delete from portal.companies where id = $1', [id]);
      return { ok: true };
    },
  }),

  defineRoute('POST', '/admin/companies/:id/domains', {
    access: 'staff',
    body: z.strictObject({ domain }),
    async handler(c: RouteContext<{ domain: string }>) {
      checkDomain(c, c.body.domain);
      await companyExists(c, c.params.id ?? '');
      await c.db.query('insert into portal.company_domains (domain, company_id) values ($1, $2)', [c.body.domain, c.params.id]);
      return { ok: true };
    },
  }),

  defineRoute('POST', '/admin/companies/:id/domains/remove', {
    access: 'staff',
    body: z.strictObject({ domain }),
    async handler(c: RouteContext<{ domain: string }>) {
      const rows = await c.db.query('delete from portal.company_domains where company_id = $1 and domain = $2 returning domain', [c.params.id, c.body.domain]);
      if (rows.length === 0) throw notFound();
      // People on that domain lose access on their next call; end their sessions now too.
      await c.db.query(`delete from portal.sessions where split_part(email, '@', 2) = $1`, [c.body.domain]);
      return { ok: true };
    },
  }),

  defineRoute('POST', '/admin/companies/:id/licences', {
    access: 'staff',
    body: licenceBody,
    async handler(c: RouteContext<{ name: string; total: number; used: number }>) {
      const companyId = c.params.id ?? '';
      await companyExists(c, companyId);
      const id = await transaction(c.config, async (tx) => {
        const [created] = await tx.query<{ id: string }>(
          'insert into portal.licences (company_id, name, total, used) values ($1, $2, $3, $4) returning id',
          [companyId, c.body.name, c.body.total, c.body.used],
        );
        await tx.query(
          `insert into portal.licence_events (licence_id, company_id, licence_name, actor, total_after, used_after, note)
           values ($1, $2, $3, $4, $5, $6, 'Licence added')`,
          [created?.id, companyId, c.body.name, c.me.email, c.body.total, c.body.used],
        );
        return created?.id as string;
      });
      return { id };
    },
  }),

  defineRoute('POST', '/admin/licences/:id', {
    access: 'staff',
    body: licenceBody,
    async handler(c: RouteContext<{ name: string; total: number; used: number }>) {
      await transaction(c.config, async (tx) => {
        const [before] = await tx.query<{ company_id: string; name: string; total: number; used: number }>(
          'select company_id, name, total, used from portal.licences where id = $1 for update', [c.params.id],
        );
        if (!before) throw notFound();
        await tx.query('update portal.licences set name = $2, total = $3, used = $4, updated_at = now() where id = $1', [c.params.id, c.body.name, c.body.total, c.body.used]);
        await tx.query(
          `insert into portal.licence_events (licence_id, company_id, licence_name, actor, total_before, total_after, used_before, used_after, note)
           values ($1, $2, $3, $4, $5, $6, $7, $8, 'Edited by IC Technology')`,
          [c.params.id, before.company_id, c.body.name, c.me.email, before.total, c.body.total, before.used, c.body.used],
        );
      });
      return { ok: true };
    },
  }),

  defineRoute('POST', '/admin/licences/:id/delete', {
    access: 'staff',
    async handler(c: RouteContext) {
      await transaction(c.config, async (tx) => {
        const [gone] = await tx.query<{ company_id: string; name: string; total: number; used: number }>(
          'delete from portal.licences where id = $1 returning company_id, name, total, used', [c.params.id],
        );
        if (!gone) throw notFound();
        await tx.query(
          `insert into portal.licence_events (company_id, licence_name, actor, total_before, used_before, note)
           values ($1, $2, $3, $4, $5, 'Licence removed')`,
          [gone.company_id, gone.name, c.me.email, gone.total, gone.used],
        );
      });
      return { ok: true };
    },
  }),
];
