// Raising requests, reading them back, and the company's licence counts.
import { z } from 'zod';
import { FORMS, KINDS, referenceOf, subjectOf } from '../../../shared/catalog.ts';
import { licenceChanges, validate, type Answers, type FieldIssue, type LicenceLine, type RequestKind } from '../../../shared/forms.ts';
import type { GatewayConfig } from '../config.ts';
import type { Db } from '../db.ts';
import { transaction } from '../db.ts';
import { requestEmail, type LicenceChangeLine } from '../emails.ts';
import { HttpError, forbidden, log, notFound } from '../http.ts';
import type { Me } from '../identity.ts';
import { sendMail } from '../mail.ts';
import { defineRoute, type RouteContext } from '../router.ts';
import { createSteps } from './runbooks.ts';

const uuid = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);

/** A client-company person works in their own company; staff name the company they mean. */
export function companyScope(me: Me, requested: string | undefined, needed: boolean): string | null {
  if (!me.staff) {
    if (!me.company) throw forbidden();
    if (requested && requested !== me.company.id) throw forbidden();
    return me.company.id;
  }
  if (!requested && needed) throw new HttpError(422, 'validation', [{ field: 'companyId', code: 'required' }]);
  return requested ?? null;
}

export interface LicenceRow {
  id: string;
  name: string;
  total: number;
  used: number;
}

export async function companyLicences(db: Db, companyId: string): Promise<LicenceRow[]> {
  return db.query<LicenceRow>('select id, name, total, used from portal.licences where company_id = $1 order by lower(name)', [companyId]);
}

const licenceOut = (row: LicenceRow) => ({ id: row.id, name: row.name, total: row.total, used: row.used, free: Math.max(0, row.total - row.used) });

interface RequestRow {
  id: string;
  number: string;
  company_id: string;
  company_name: string;
  kind: RequestKind;
  subject: string;
  answers: Answers;
  licence_changes: Array<LicenceChangeLine & { licenceId: string }>;
  licence_names: Record<string, string>;
  requested_by: string;
  created_at: Date;
  email_status: 'pending' | 'sent' | 'failed';
  email_sent_at: Date | null;
  status: 'open' | 'done';
  completed_at: Date | null;
  completed_by: string | null;
}

const REQUEST_SELECT = `
  select r.id, r.number, r.company_id, c.name as company_name, r.kind, r.subject, r.answers, r.licence_changes,
         r.licence_names, r.requested_by, r.created_at, r.email_status, r.email_sent_at, r.status, r.completed_at, r.completed_by
    from portal.requests r join portal.companies c on c.id = r.company_id`;

/** Emails the request to the helpdesk and records how that went. Never throws. */
export async function deliver(config: GatewayConfig, db: Db, row: RequestRow): Promise<'sent' | 'failed'> {
  const reference = referenceOf(row.number);
  const message = requestEmail({
    reference,
    schema: FORMS[row.kind],
    subject: row.subject,
    companyName: row.company_name,
    requestedBy: row.requested_by,
    createdAt: new Date(row.created_at),
    answers: row.answers,
    licenceName: (id) => row.licence_names[id] ?? 'Unknown licence',
    licenceChanges: row.licence_changes,
    link: `${config.origin}/requests/${row.id}`,
    helpdesk: config.helpdeskEmail,
  });
  let status: 'sent' | 'failed' = 'sent';
  let problem: string | null = null;
  try {
    await sendMail(config, message);
  } catch (error) {
    status = 'failed';
    problem = (error as { code?: string }).code?.slice(0, 40) ?? 'send_failed';
    log('error', 'mail.request_failed', { reference, code: problem });
  }
  await db.query(
    `update portal.requests
        set email_status = $2, email_attempts = email_attempts + 1, email_error = $3,
            email_sent_at = case when $2 = 'sent' then now() else email_sent_at end
      where id = $1`,
    [row.id, status, problem],
  );
  return status;
}

function listItem(row: RequestRow) {
  return {
    id: row.id, reference: referenceOf(row.number), kind: row.kind, subject: row.subject,
    companyId: row.company_id, companyName: row.company_name, requestedBy: row.requested_by,
    createdAt: row.created_at, emailStatus: row.email_status, status: row.status, completedAt: row.completed_at,
  };
}

async function loadRequest(c: RouteContext, id: string): Promise<RequestRow> {
  const [row] = await c.db.query<RequestRow>(`${REQUEST_SELECT} where r.id = $1`, [id]);
  // Someone else's company's request looks exactly like one that does not exist.
  if (!row || (!c.me.staff && row.company_id !== c.me.company?.id)) throw notFound();
  return row;
}

export const requestRoutes = [
  defineRoute('GET', '/licences', {
    access: 'user',
    query: z.strictObject({ companyId: uuid.optional() }),
    async handler(c: RouteContext<unknown, { companyId?: string }>) {
      const companyId = companyScope(c.me, c.query.companyId, true) as string;
      return { licences: (await companyLicences(c.db, companyId)).map(licenceOut) };
    },
  }),

  defineRoute('GET', '/requests', {
    access: 'user',
    query: z.strictObject({ companyId: uuid.optional() }),
    async handler(c: RouteContext<unknown, { companyId?: string }>) {
      const companyId = companyScope(c.me, c.query.companyId, false);
      const rows = companyId
        ? await c.db.query<RequestRow>(`${REQUEST_SELECT} where r.company_id = $1 order by r.created_at desc limit 500`, [companyId])
        : await c.db.query<RequestRow>(`${REQUEST_SELECT} order by r.created_at desc limit 500`);
      return { requests: rows.map(listItem) };
    },
  }),

  defineRoute('GET', '/requests/:id', {
    access: 'user',
    async handler(c: RouteContext) {
      const row = await loadRequest(c, c.params.id ?? '');
      return {
        request: {
          ...listItem(row), answers: row.answers, licenceNames: row.licence_names, emailSentAt: row.email_sent_at,
          // Which engineer finished it is for ICTechnology; the company sees that ICTechnology did.
          completedBy: row.completed_by === null ? null : c.me.staff ? row.completed_by : 'ICTechnology',
          licenceChanges: row.licence_changes.map(({ name, change, usedAfter, totalAfter }) => ({ name, change, usedAfter, totalAfter })),
        },
      };
    },
  }),

  defineRoute('POST', '/requests', {
    access: 'user',
    body: z.strictObject({
      kind: z.enum(KINDS as [RequestKind, ...RequestKind[]]),
      answers: z.record(z.string().max(64), z.unknown()),
      companyId: uuid.optional(),
    }),
    async handler(c: RouteContext<{ kind: RequestKind; answers: Answers; companyId?: string }>) {
      const companyId = companyScope(c.me, c.body.companyId, true) as string;
      const schema = FORMS[c.body.kind];
      const { clean, issues } = validate(schema, c.body.answers);

      // Every licence chosen must be one of this company's.
      const known = new Map((await companyLicences(c.db, companyId)).map((row) => [row.id, row]));
      for (const section of schema.sections) {
        for (const field of section.fields) {
          if (field.type !== 'licences' || !Array.isArray(clean[field.id])) continue;
          if ((clean[field.id] as LicenceLine[]).some((line) => !known.has(line.licenceId))) issues.push({ field: field.id, code: 'option' });
        }
      }
      if (issues.length > 0) throw new HttpError(422, 'validation', issues);

      const changes = licenceChanges(schema, clean);
      const names: Record<string, string> = {};
      for (const section of schema.sections) {
        for (const field of section.fields) {
          if (field.type !== 'licences' || !Array.isArray(clean[field.id])) continue;
          for (const line of clean[field.id] as LicenceLine[]) names[line.licenceId] = known.get(line.licenceId)?.name ?? 'Unknown licence';
        }
      }
      const subject = subjectOf(c.body.kind, clean, (id) => names[id] ?? 'Unknown licence');

      const row = await transaction(c.config, async (tx) => {
        const ids = [...changes.keys()];
        const locked = ids.length === 0 ? [] : await tx.query<LicenceRow>(
          'select id, name, total, used from portal.licences where company_id = $1 and id = any($2::uuid[]) order by id for update',
          [companyId, ids],
        );
        const byId = new Map(locked.map((item) => [item.id, item]));
        // Taking a seat needs a free one; returning one never goes below zero.
        const short: FieldIssue[] = [];
        for (const [id, delta] of changes) {
          const licence = byId.get(id);
          if (!licence) throw new HttpError(409, 'licences_changed');
          if (delta > 0 && licence.used + delta > licence.total) {
            for (const section of schema.sections) {
              for (const field of section.fields) {
                if (field.type === 'licences' && field.effect === 'take' && Array.isArray(clean[field.id])
                  && (clean[field.id] as LicenceLine[]).some((line) => line.licenceId === id)) short.push({ field: field.id, code: 'no_seats' });
              }
            }
          }
        }
        if (short.length > 0) throw new HttpError(422, 'validation', short);

        const applied: Array<LicenceChangeLine & { licenceId: string }> = [];
        for (const [id, delta] of changes) {
          const before = byId.get(id) as LicenceRow;
          const [after] = await tx.query<LicenceRow>(
            'update portal.licences set used = greatest(0, used + $2), updated_at = now() where id = $1 returning id, name, total, used',
            [id, delta],
          );
          if (!after) throw new HttpError(409, 'licences_changed');
          applied.push({ licenceId: id, name: after.name, change: after.used - before.used, usedAfter: after.used, totalAfter: after.total });
        }

        const [inserted] = await tx.query<{ id: string }>(
          `insert into portal.requests (company_id, kind, subject, answers, licence_changes, licence_names, requested_by)
           values ($1, $2, $3, $4, $5, $6, $7) returning id`,
          [companyId, c.body.kind, subject, JSON.stringify(clean), JSON.stringify(applied.filter((item) => item.change !== 0)), JSON.stringify(names), c.me.email],
        );
        const requestId = inserted?.id as string;
        await createSteps(tx, { companyId, requestId, kind: c.body.kind, answers: clean, requestedBy: c.me.email });
        for (const item of applied) {
          const before = byId.get(item.licenceId) as LicenceRow;
          await tx.query(
            `insert into portal.licence_events (licence_id, company_id, licence_name, request_id, actor, total_before, total_after, used_before, used_after, note)
             values ($1, $2, $3, $4, $5, $6, $6, $7, $8, $9)`,
            [item.licenceId, companyId, item.name, requestId, c.me.email, before.total, before.used, item.usedAfter, `${FORMS[c.body.kind].title} request`],
          );
        }
        const [full] = await tx.query<RequestRow>(`${REQUEST_SELECT} where r.id = $1`, [requestId]);
        return full as RequestRow;
      });

      const emailStatus = await deliver(c.config, c.db, row);
      return { id: row.id, reference: referenceOf(row.number), emailStatus };
    },
  }),

  defineRoute('POST', '/requests/:id/resend', {
    access: 'user',
    async handler(c: RouteContext) {
      const row = await loadRequest(c, c.params.id ?? '');
      const emailStatus = row.email_status === 'sent' ? 'sent' : await deliver(c.config, c.db, row);
      return { emailStatus };
    },
  }),
];
