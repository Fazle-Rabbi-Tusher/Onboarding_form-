// ICTechnology staff: how each company is set up, its backups, notes on its people, its
// onboarding and offboarding steps, and for each request the plan and the person's Microsoft 365
// details. None of this is ever shown to client people, or put in the helpdesk email (which is
// copied to the person who raised the request).
import { z } from 'zod';
import { FORMS } from '../../../shared/catalog.ts';
import type { Answers, RequestKind } from '../../../shared/forms.ts';
import {
  BACKUP_COVERS, CHECKLIST_KINDS, DEFAULT_STEPS, MAX_STEP_LENGTH, MAX_STEPS, hasChecklist, personOf, planSteps,
  type BackupCover, type ChecklistKind, type CompanyBackup, type PersonLookup,
} from '../../../shared/runbooks.ts';
import { LookupError, createCippLookup, sampleLookup } from '../cipp.ts';
import type { GatewayConfig } from '../config.ts';
import type { Db } from '../db.ts';
import { transaction } from '../db.ts';
import { HttpError, log, notFound } from '../http.ts';
import { domainOf } from '../identity.ts';
import { defineRoute, type RouteContext } from '../router.ts';

const uuid = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
const productName = z.string().trim().min(1).max(120);
const email = z.preprocess(
  (value) => (typeof value === 'string' ? value.trim().toLowerCase() : value),
  z.string().max(254).regex(/^[^\s@]{1,64}@[a-z0-9.-]{1,190}\.[a-z]{2,24}$/),
);
const tenant = z.preprocess(
  (value) => (typeof value === 'string' ? value.trim().toLowerCase() || null : value),
  z.string().regex(/^[a-z0-9.-]{3,190}$/).nullable(),
);
const step = z.string().trim().min(1).max(MAX_STEP_LENGTH).refine((value) => !/[\r\n]/.test(value));

async function companyExists(db: Db, id: string): Promise<void> {
  const rows = await db.query('select 1 from portal.companies where id = $1', [id]);
  if (rows.length === 0) throw notFound();
}

interface BackupRow {
  product_id: string;
  product_name: string;
  covers: BackupCover[];
  all_users: boolean;
  notes: string;
}

async function companyBackups(db: Db, companyId: string): Promise<CompanyBackup[]> {
  const rows = await db.query<BackupRow>(
    `select b.product_id, p.name as product_name, b.covers, b.all_users, b.notes
       from portal.company_backups b join portal.backup_products p on p.id = b.product_id
      where b.company_id = $1 order by lower(p.name)`,
    [companyId],
  );
  return rows.map((row) => ({ productId: row.product_id, productName: row.product_name, covers: row.covers, allUsers: row.all_users, notes: row.notes }));
}

interface PersonRow {
  id: string;
  email: string;
  notes: string;
  product_ids: string[] | null;
  updated_by: string;
  updated_at: Date;
}

const PERSON_SELECT = `
  select p.id, p.email, p.notes, p.updated_by, p.updated_at,
         (select array_agg(pb.product_id order by pb.product_id) from portal.person_backups pb where pb.person_id = p.id) as product_ids
    from portal.people p`;

const personOut = (row: PersonRow) => ({
  id: row.id, email: row.email, notes: row.notes, backupProductIds: row.product_ids ?? [], updatedBy: row.updated_by, updatedAt: row.updated_at,
});

async function checklistSteps(db: Db, companyId: string, kind: ChecklistKind): Promise<string[] | null> {
  const [row] = await db.query<{ steps: string[] }>('select steps from portal.checklists where company_id = $1 and kind = $2', [companyId, kind]);
  return row ? row.steps : null;
}

/** Makes a new request's own copy of its steps. Runs inside the request's transaction. */
export async function createSteps(tx: Db, input: { companyId: string; requestId: string; kind: RequestKind; answers: Answers; requestedBy: string }): Promise<void> {
  if (!hasChecklist(input.kind)) return;
  const person = personOf(input.kind, input.answers);
  const [record] = person.email
    ? await tx.query<PersonRow>(`${PERSON_SELECT} where p.company_id = $1 and p.email = $2`, [input.companyId, person.email])
    : [];
  const steps = planSteps({
    kind: input.kind,
    answers: input.answers,
    requestedBy: input.requestedBy,
    steps: await checklistSteps(tx, input.companyId, input.kind),
    backups: await companyBackups(tx, input.companyId),
    personBackups: record?.product_ids ?? [],
  });
  for (const [position, text] of steps.entries()) {
    await tx.query('insert into portal.request_steps (request_id, position, text) values ($1, $2, $3)', [input.requestId, position, text]);
  }
}

let cipp: { key: string; client: ReturnType<typeof createCippLookup> } | undefined;

/** Looks the person up in the company's tenant. Never throws: a failure is recorded as a code. */
async function lookUp(config: GatewayConfig, tenantName: string, address: string): Promise<{ data: PersonLookup | null; error: string | null }> {
  const source = config.lookup;
  if (source.kind === 'sample') return { data: sampleLookup(address), error: null };
  if (source.kind !== 'cipp') return { data: null, error: 'lookup_off' };
  const key = [source.url, source.tenantId, source.clientId, source.clientSecret, source.scope].join('\u0000');
  if (!cipp || cipp.key !== key) cipp = { key, client: createCippLookup(source) };
  try {
    return { data: await cipp.client.lookup(tenantName, address), error: null };
  } catch (error) {
    const code = error instanceof LookupError ? error.code : 'cipp_failed';
    log('warn', 'lookup.failed', { code });
    return { data: null, error: code.slice(0, 40) };
  }
}

interface LookupRow {
  source: 'cipp' | 'sample';
  taken_at: Date;
  taken_by: string;
  data: PersonLookup | null;
  error: string | null;
}

const lookupOut = (row: LookupRow | undefined) => (row ? { source: row.source, takenAt: row.taken_at, takenBy: row.taken_by, data: row.data, error: row.error } : null);

export const runbookRoutes = [
  defineRoute('GET', '/admin/backup-products', {
    access: 'staff',
    async handler(c: RouteContext) {
      const rows = await c.db.query<{ id: string; name: string; companies: string }>(
        `select p.id, p.name, (select count(*) from portal.company_backups b where b.product_id = p.id) as companies
           from portal.backup_products p order by lower(p.name)`,
      );
      return { products: rows.map((row) => ({ id: row.id, name: row.name, companyCount: Number(row.companies) })) };
    },
  }),

  defineRoute('POST', '/admin/backup-products', {
    access: 'staff',
    body: z.strictObject({ name: productName }),
    async handler(c: RouteContext<{ name: string }>) {
      const [row] = await c.db.query<{ id: string }>('insert into portal.backup_products (name) values ($1) returning id', [c.body.name]);
      return { id: row?.id };
    },
  }),

  defineRoute('POST', '/admin/backup-products/:id/delete', {
    access: 'staff',
    async handler(c: RouteContext) {
      const used = await c.db.query('select 1 from portal.company_backups where product_id = $1 limit 1', [c.params.id]);
      if (used.length > 0) throw new HttpError(409, 'in_use');
      const rows = await c.db.query('delete from portal.backup_products where id = $1 returning id', [c.params.id]);
      if (rows.length === 0) throw notFound();
      return { ok: true };
    },
  }),

  defineRoute('GET', '/admin/companies/:id/runbook', {
    access: 'staff',
    async handler(c: RouteContext) {
      const id = c.params.id ?? '';
      const [company] = await c.db.query<{ setup_notes: string; m365_tenant: string | null; first_domain: string | null }>(
        `select setup_notes, m365_tenant, (select min(domain) from portal.company_domains d where d.company_id = c.id) as first_domain
           from portal.companies c where id = $1`,
        [id],
      );
      if (!company) throw notFound();
      const people = await c.db.query<PersonRow>(`${PERSON_SELECT} where p.company_id = $1 order by p.email`, [id]);
      const checklists: Record<string, { steps: string[]; custom: boolean }> = {};
      for (const kind of CHECKLIST_KINDS) {
        const own = await checklistSteps(c.db, id, kind);
        checklists[kind] = { steps: own ?? DEFAULT_STEPS[kind], custom: own !== null };
      }
      return {
        setupNotes: company.setup_notes,
        m365Tenant: company.m365_tenant,
        defaultTenant: company.first_domain,
        lookupSource: c.config.lookup.kind,
        backups: await companyBackups(c.db, id),
        checklists,
        people: people.map(personOut),
      };
    },
  }),

  defineRoute('POST', '/admin/companies/:id/setup', {
    access: 'staff',
    body: z.strictObject({ setupNotes: z.string().max(8000), m365Tenant: tenant }),
    async handler(c: RouteContext<{ setupNotes: string; m365Tenant: string | null }>) {
      const rows = await c.db.query('update portal.companies set setup_notes = $2, m365_tenant = $3 where id = $1 returning id', [c.params.id, c.body.setupNotes.trim(), c.body.m365Tenant]);
      if (rows.length === 0) throw notFound();
      return { ok: true };
    },
  }),

  defineRoute('POST', '/admin/companies/:id/backups', {
    access: 'staff',
    body: z.strictObject({
      productId: uuid,
      covers: z.array(z.enum(BACKUP_COVERS.map((item) => item.value) as [BackupCover, ...BackupCover[]])).max(BACKUP_COVERS.length),
      allUsers: z.boolean(),
      notes: z.string().max(2000),
    }),
    async handler(c: RouteContext<{ productId: string; covers: BackupCover[]; allUsers: boolean; notes: string }>) {
      await companyExists(c.db, c.params.id ?? '');
      const product = await c.db.query('select 1 from portal.backup_products where id = $1', [c.body.productId]);
      if (product.length === 0) throw new HttpError(422, 'validation', [{ field: 'productId', code: 'option' }]);
      await c.db.query(
        `insert into portal.company_backups (company_id, product_id, covers, all_users, notes) values ($1, $2, $3, $4, $5)
         on conflict (company_id, product_id) do update set covers = excluded.covers, all_users = excluded.all_users, notes = excluded.notes, updated_at = now()`,
        [c.params.id, c.body.productId, [...new Set(c.body.covers)], c.body.allUsers, c.body.notes.trim()],
      );
      return { ok: true };
    },
  }),

  defineRoute('POST', '/admin/companies/:id/backups/remove', {
    access: 'staff',
    body: z.strictObject({ productId: uuid }),
    async handler(c: RouteContext<{ productId: string }>) {
      await transaction(c.config, async (tx) => {
        const rows = await tx.query('delete from portal.company_backups where company_id = $1 and product_id = $2 returning product_id', [c.params.id, c.body.productId]);
        if (rows.length === 0) throw notFound();
        await tx.query(
          'delete from portal.person_backups pb using portal.people p where pb.person_id = p.id and p.company_id = $1 and pb.product_id = $2',
          [c.params.id, c.body.productId],
        );
      });
      return { ok: true };
    },
  }),

  defineRoute('POST', '/admin/companies/:id/checklists', {
    access: 'staff',
    body: z.strictObject({ kind: z.enum(['onboard', 'offboard']), steps: z.array(step).min(1).max(MAX_STEPS).nullable() }),
    async handler(c: RouteContext<{ kind: ChecklistKind; steps: string[] | null }>) {
      await companyExists(c.db, c.params.id ?? '');
      if (c.body.steps === null) {
        // Back to the portal's default steps.
        await c.db.query('delete from portal.checklists where company_id = $1 and kind = $2', [c.params.id, c.body.kind]);
      } else {
        await c.db.query(
          `insert into portal.checklists (company_id, kind, steps, updated_by) values ($1, $2, $3, $4)
           on conflict (company_id, kind) do update set steps = excluded.steps, updated_by = excluded.updated_by, updated_at = now()`,
          [c.params.id, c.body.kind, JSON.stringify(c.body.steps), c.me.email],
        );
      }
      return { ok: true };
    },
  }),

  defineRoute('POST', '/admin/companies/:id/people', {
    access: 'staff',
    body: z.strictObject({ email, notes: z.string().max(4000), backupProductIds: z.array(uuid).max(20) }),
    async handler(c: RouteContext<{ email: string; notes: string; backupProductIds: string[] }>) {
      const companyId = c.params.id ?? '';
      await companyExists(c.db, companyId);
      const onDomain = await c.db.query('select 1 from portal.company_domains where company_id = $1 and domain = $2', [companyId, domainOf(c.body.email)]);
      if (onDomain.length === 0) throw new HttpError(422, 'validation', [{ field: 'email', code: 'not_company_domain' }]);
      const products = [...new Set(c.body.backupProductIds)];
      const id = await transaction(c.config, async (tx) => {
        // Only products this company uses can cover one of its people.
        const known = await tx.query<{ product_id: string }>('select product_id from portal.company_backups where company_id = $1 and product_id = any($2::uuid[])', [companyId, products]);
        if (known.length !== products.length) throw new HttpError(422, 'validation', [{ field: 'backupProductIds', code: 'option' }]);
        const [row] = await tx.query<{ id: string }>(
          `insert into portal.people (company_id, email, notes, updated_by) values ($1, $2, $3, $4)
           on conflict (company_id, email) do update set notes = excluded.notes, updated_by = excluded.updated_by, updated_at = now()
           returning id`,
          [companyId, c.body.email, c.body.notes.trim(), c.me.email],
        );
        const personId = row?.id as string;
        await tx.query('delete from portal.person_backups where person_id = $1', [personId]);
        for (const product of products) await tx.query('insert into portal.person_backups (person_id, product_id) values ($1, $2)', [personId, product]);
        return personId;
      });
      return { id };
    },
  }),

  defineRoute('POST', '/admin/people/:id/delete', {
    access: 'staff',
    async handler(c: RouteContext) {
      const rows = await c.db.query('delete from portal.people where id = $1 returning id', [c.params.id]);
      if (rows.length === 0) throw notFound();
      return { ok: true };
    },
  }),

  defineRoute('GET', '/admin/requests/:id/plan', {
    access: 'staff',
    async handler(c: RouteContext) {
      const [request] = await c.db.query<{ id: string; company_id: string; kind: RequestKind; answers: Answers; setup_notes: string }>(
        `select r.id, r.company_id, r.kind, r.answers, c.setup_notes
           from portal.requests r join portal.companies c on c.id = r.company_id where r.id = $1`,
        [c.params.id],
      );
      if (!request) throw notFound();
      const person = personOf(request.kind, request.answers);
      const steps = await c.db.query<{ id: string; text: string; done_at: Date | null; done_by: string | null }>(
        'select id, text, done_at, done_by from portal.request_steps where request_id = $1 order by position', [request.id],
      );
      const [record] = person.email
        ? await c.db.query<PersonRow>(`${PERSON_SELECT} where p.company_id = $1 and p.email = $2`, [request.company_id, person.email])
        : [];
      const [lookup] = await c.db.query<LookupRow>('select source, taken_at, taken_by, data, error from portal.request_lookups where request_id = $1', [request.id]);
      return {
        kindTitle: FORMS[request.kind].title,
        person,
        // A new starter has no account to look up yet.
        canLookUp: (request.kind === 'offboard' || request.kind === 'change') && person.email !== '',
        lookupSource: c.config.lookup.kind,
        steps: steps.map((row) => ({ id: row.id, text: row.text, doneAt: row.done_at, doneBy: row.done_by })),
        record: record ? personOut(record) : null,
        backups: await companyBackups(c.db, request.company_id),
        setupNotes: request.setup_notes,
        lookup: lookupOut(lookup),
      };
    },
  }),

  defineRoute('POST', '/admin/requests/:id/lookup', {
    access: 'staff',
    async handler(c: RouteContext) {
      const [request] = await c.db.query<{ id: string; kind: RequestKind; answers: Answers; tenant: string | null }>(
        `select r.id, r.kind, r.answers,
                coalesce(c.m365_tenant, (select min(domain) from portal.company_domains d where d.company_id = c.id)) as tenant
           from portal.requests r join portal.companies c on c.id = r.company_id where r.id = $1`,
        [c.params.id],
      );
      if (!request) throw notFound();
      const person = personOf(request.kind, request.answers);
      if (!(request.kind === 'offboard' || request.kind === 'change') || !person.email) throw new HttpError(409, 'nothing_to_look_up');
      if (c.config.lookup.kind === 'none') throw new HttpError(409, 'lookup_off');
      if (!request.tenant) throw new HttpError(409, 'no_tenant');
      const result = await lookUp(c.config, request.tenant, person.email);
      const [row] = await c.db.query<LookupRow>(
        `insert into portal.request_lookups (request_id, source, taken_by, data, error) values ($1, $2, $3, $4, $5)
         on conflict (request_id) do update set source = excluded.source, taken_at = now(), taken_by = excluded.taken_by,
           -- A failed lookup keeps the last good details, so a later outage does not lose them.
           data = coalesce(excluded.data, portal.request_lookups.data), error = excluded.error
         returning source, taken_at, taken_by, data, error`,
        [request.id, c.config.lookup.kind, c.me.email, result.data ? JSON.stringify(result.data) : null, result.error],
      );
      return { lookup: lookupOut(row) };
    },
  }),

  defineRoute('POST', '/admin/requests/:id/status', {
    access: 'staff',
    body: z.strictObject({ status: z.enum(['open', 'done']) }),
    async handler(c: RouteContext<{ status: 'open' | 'done' }>) {
      const rows = await c.db.query(
        `update portal.requests
            set status = $2,
                completed_at = case when $2 = 'done' then coalesce(completed_at, now()) end,
                completed_by = case when $2 = 'done' then coalesce(completed_by, $3) end
          where id = $1 returning id`,
        [c.params.id, c.body.status, c.me.email],
      );
      if (rows.length === 0) throw notFound();
      return { ok: true };
    },
  }),

  defineRoute('POST', '/admin/steps/:id', {
    access: 'staff',
    body: z.strictObject({ done: z.boolean() }),
    async handler(c: RouteContext<{ done: boolean }>) {
      const rows = await c.db.query(
        `update portal.request_steps
            set done_at = case when $2 then coalesce(done_at, now()) end, done_by = case when $2 then coalesce(done_by, $3) end
          where id = $1 returning id`,
        [c.params.id, c.body.done, c.me.email],
      );
      if (rows.length === 0) throw notFound();
      return { ok: true };
    },
  }),
];
