// Dashboard, forms, drafts, requests, attachments.
import { z } from 'zod';
import { sha256Hex } from '../crypto.ts';
import { HttpError, fileResponse, notFound } from '../http.ts';
import { defineRoute, type Route, type RouteContext } from '../router.ts';
import { accessToken } from '../session.ts';
import { storageDownload, storageUpload } from '../upstream.ts';

const id = z.uuid();
const answers = z.record(z.string().max(64), z.unknown());
const localTime = z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/);
const offset = z.string().regex(/^[+-]\d{2}:\d{2}$/);
const zone = z.string().regex(/^[A-Za-z_]+(\/[A-Za-z0-9_+-]+){1,2}$/).max(64);
const evidenceRef = z.string().regex(/^[A-Za-z0-9 _.:#/-]{1,80}$/);
const note = z.string().max(500);
const kind = z.enum(['onboard', 'offboard', 'change', 'purchase']);
const intInQuery = z.string().regex(/^\d{1,6}$/).transform(Number);

const timing = {
  immediate: z.boolean().optional(),
  effectiveLocal: localTime.optional(),
  timeZone: zone.optional(),
  offset: offset.optional(),
};

const submitBody = z.strictObject({ kind, formId: id, formVersion: z.int().min(1), answers, draftId: id.optional(), ...timing });
const reviseBody = z.strictObject({
  expectedRevision: z.int().min(1), changeReason: z.string().min(1).max(500), formVersion: z.int().min(1), answers, ...timing,
});
const draftBody = z.strictObject({
  draftId: id.optional(), formId: id, formVersion: z.int().min(1), answers,
  timing: z.strictObject(timing).optional(), expectedVersion: z.int().min(0),
});

const FILE_TYPES = ['application/pdf', 'image/png', 'image/jpeg'] as const;
const MAX_FILE = 3 * 1024 * 1024;

/** The first bytes must agree with the declared type; the browser's word is not enough. */
function looksLike(mime: string, b: Uint8Array): boolean {
  if (mime === 'application/pdf') return b[0] === 0x25 && b[1] === 0x50 && b[2] === 0x44 && b[3] === 0x46 && b[4] === 0x2d;
  if (mime === 'image/png') return b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47 && b[4] === 0x0d && b[5] === 0x0a && b[6] === 0x1a && b[7] === 0x0a;
  if (mime === 'image/jpeg') return b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff;
  return false;
}

const p = (c: RouteContext): Record<string, unknown> => ({ p_ctx: c.ctx });

export const requestRoutes: Route[] = [
  defineRoute('GET', '/dashboard', {
    summary: 'Counts and shortcuts for the active company.', tag: 'Requests', access: 'active',
    handler: (c) => c.rpc('dashboard', p(c)),
  }),

  // ---- forms --------------------------------------------------------------
  defineRoute('GET', '/forms', {
    summary: 'Published forms, and drafts for people who manage forms.', tag: 'Forms', access: 'active',
    handler: (c) => c.rpc('forms_list', p(c)),
  }),
  defineRoute('GET', '/forms/:id', {
    summary: 'One form version with the catalogue it needs.', tag: 'Forms', access: 'active',
    query: z.strictObject({ version: intInQuery.optional() }),
    handler: (c: RouteContext<unknown, { version?: number }>) =>
      c.rpc('form_get', { ...p(c), p_form_id: c.params.id, p_version: c.query.version ?? null }),
  }),
  defineRoute('POST', '/forms/blueprints', {
    summary: 'Install the four starter forms as drafts.', tag: 'Forms', access: 'active',
    handler: (c) => c.rpc('forms_install_blueprints', p(c)),
  }),
  defineRoute('POST', '/forms/:id/draft', {
    summary: 'Save a form draft.', tag: 'Forms', access: 'active',
    body: z.strictObject({
      schema: z.record(z.string(), z.unknown()), note: z.string().max(300).optional(), name: z.string().max(80).optional(),
      expectedVersion: z.int().min(0),
    }),
    handler: (c: RouteContext<{ schema: unknown; note?: string; name?: string; expectedVersion: number }>) =>
      c.rpc('form_draft_save', {
        ...p(c),
        p_payload: { formId: c.params.id, schema: c.body.schema, ...(c.body.note !== undefined ? { note: c.body.note } : {}), ...(c.body.name !== undefined ? { name: c.body.name } : {}) },
        p_expected_version: c.body.expectedVersion,
      }),
  }),
  defineRoute('POST', '/forms/:id/publish', {
    summary: 'Publish the reviewed draft. Bound to the exact draft content.', tag: 'Forms', access: 'active', idempotent: true,
    body: z.strictObject({ version: z.int().min(1), schemaHash: z.string().regex(/^[0-9a-f]{64}$/) }),
    async handler(c: RouteContext<{ version: number; schemaHash: string }>) {
      const proof = await c.proof('form.publish', c.params.id as string, c.body.version, { schemaHash: c.body.schemaHash });
      return c.rpc('form_publish', { ...p(c), p_key: c.key, p_payload: { formId: c.params.id, version: c.body.version }, p_proof: proof });
    },
  }),
  defineRoute('POST', '/forms/:id/rollback', {
    summary: 'Start a draft from an earlier published version.', tag: 'Forms', access: 'active',
    body: z.strictObject({ fromVersion: z.int().min(1) }),
    handler: (c: RouteContext<{ fromVersion: number }>) =>
      c.rpc('form_rollback_draft', { ...p(c), p_payload: { formId: c.params.id, fromVersion: c.body.fromVersion } }),
  }),
  defineRoute('POST', '/forms/:id/discard', {
    summary: 'Discard the current draft.', tag: 'Forms', access: 'active',
    handler: (c) => c.rpc('form_draft_discard', { ...p(c), p_payload: { formId: c.params.id } }),
  }),

  // ---- drafts -------------------------------------------------------------
  defineRoute('GET', '/drafts', {
    summary: 'This person\'s saved drafts.', tag: 'Requests', access: 'active',
    handler: (c) => c.rpc('drafts_list', p(c)),
  }),
  defineRoute('GET', '/drafts/:id', {
    summary: 'One saved draft.', tag: 'Requests', access: 'active',
    handler: (c) => c.rpc('draft_get', { ...p(c), p_draft_id: c.params.id }),
  }),
  defineRoute('POST', '/drafts', {
    summary: 'Save a draft request.', tag: 'Requests', access: 'active', body: draftBody,
    handler: (c: RouteContext<z.infer<typeof draftBody>>) => {
      const { expectedVersion, ...payload } = c.body;
      return c.rpc('draft_save', { ...p(c), p_payload: payload, p_expected_version: expectedVersion });
    },
  }),
  defineRoute('POST', '/drafts/:id/delete', {
    summary: 'Delete a draft.', tag: 'Requests', access: 'active',
    handler: (c) => c.rpc('draft_delete', { ...p(c), p_payload: { draftId: c.params.id } }),
  }),
  defineRoute('POST', '/time/resolve', {
    summary: 'Resolve a local date and time to an exact instant, reporting gaps and overlaps.', tag: 'Requests', access: 'active',
    body: z.strictObject({ effectiveLocal: localTime, timeZone: zone.optional(), offset: offset.optional() }),
    handler: (c) => c.rpc('time_resolve', { ...p(c), p_payload: c.body }),
  }),

  // ---- requests -----------------------------------------------------------
  defineRoute('GET', '/requests', {
    summary: 'Requests this person may see, filtered and paged.', tag: 'Requests', access: 'active',
    query: z.strictObject({
      scope: z.enum(['all', 'mine', 'awaiting_me', 'open']).optional(),
      state: z.enum(['submitted', 'approved', 'rejected', 'in_progress', 'completed', 'cancelled', 'cancellation_review']).optional(),
      kind: kind.optional(),
      urgent: z.enum(['true', 'false']).transform((v) => v === 'true').optional(),
      reference: z.string().regex(/^[A-Za-z0-9-]{1,24}$/).optional(),
      limit: intInQuery.optional(),
      offset: intInQuery.optional(),
    }),
    handler: (c) => c.rpc('requests_list', { ...p(c), p_filters: c.query }),
  }),
  defineRoute('GET', '/requests/:id', {
    summary: 'One request with only the fields this person\'s role may see.', tag: 'Requests', access: 'active',
    handler: (c) => c.rpc('request_get', { ...p(c), p_request_id: c.params.id }),
  }),
  defineRoute('POST', '/requests', {
    summary: 'Submit a request. Repeating the same key returns the same request.', tag: 'Requests', access: 'active', idempotent: true,
    body: submitBody,
    handler: (c) => c.rpc('request_submit', { ...p(c), p_key: c.key, p_payload: c.body }),
  }),
  defineRoute('POST', '/requests/:id/decide', {
    summary: 'Approve or reject. Needs a fresh authenticator check and the exact revision.', tag: 'Requests', access: 'active', idempotent: true,
    body: z.strictObject({ decision: z.enum(['approve', 'reject']), revision: z.int().min(1), reason: note.optional() }),
    async handler(c: RouteContext<{ decision: string; revision: number; reason?: string }>) {
      const proof = await c.proof('request.decide', c.params.id as string, c.body.revision, { decision: c.body.decision });
      return c.rpc('request_decide', { ...p(c), p_key: c.key, p_payload: { requestId: c.params.id, ...c.body }, p_proof: proof });
    },
  }),
  defineRoute('POST', '/requests/:id/acknowledge', {
    summary: 'Acknowledge an urgent request.', tag: 'Requests', access: 'active',
    handler: (c) => c.rpc('request_acknowledge', { ...p(c), p_payload: { requestId: c.params.id } }),
  }),
  defineRoute('POST', '/requests/:id/start', {
    summary: 'Start work on an approved request.', tag: 'Requests', access: 'active', idempotent: true,
    handler: (c) => c.rpc('request_start', { ...p(c), p_key: c.key, p_payload: { requestId: c.params.id } }),
  }),
  defineRoute('POST', '/requests/:id/verify-task', {
    summary: 'Record the verified outcome of one task.', tag: 'Requests', access: 'active', idempotent: true,
    body: z.strictObject({
      taskId: id, outcome: z.enum(['done', 'not_applicable', 'exception']), expectedVersion: z.int().min(0),
      note: note.optional(), evidenceRef: evidenceRef.optional(), employeeId: id.optional(),
    }),
    handler: (c) => c.rpc('request_verify_task', { ...p(c), p_key: c.key, p_payload: { requestId: c.params.id, ...(c.body as object) } }),
  }),
  defineRoute('POST', '/requests/:id/task-signoff', {
    summary: 'Independently sign off a task closed as an exception.', tag: 'Requests', access: 'active',
    body: z.strictObject({ taskId: id }),
    async handler(c: RouteContext<{ taskId: string }>) {
      const proof = await c.proof('request.task_signoff', c.body.taskId, null, { taskId: c.body.taskId });
      return c.rpc('request_task_signoff', { ...p(c), p_payload: { requestId: c.params.id, taskId: c.body.taskId }, p_proof: proof });
    },
  }),
  defineRoute('POST', '/requests/:id/stock-retry', {
    summary: 'Re-check stock for lines that were short.', tag: 'Requests', access: 'active',
    handler: (c) => c.rpc('request_stock_retry', { ...p(c), p_payload: { requestId: c.params.id } }),
  }),
  defineRoute('POST', '/requests/:id/revise', {
    summary: 'Replace the answers with a new revision. Earlier approval no longer applies.', tag: 'Requests', access: 'active', idempotent: true,
    body: reviseBody,
    handler: (c) => c.rpc('request_revise', { ...p(c), p_key: c.key, p_payload: { requestId: c.params.id, ...(c.body as object) } }),
  }),
  defineRoute('POST', '/requests/:id/cancel', {
    summary: 'Cancel, or ask for cancellation review once work has started.', tag: 'Requests', access: 'active', idempotent: true,
    body: z.strictObject({ reasonCode: z.string().regex(/^[a-z_]{2,40}$/) }),
    handler: (c) => c.rpc('request_cancel', { ...p(c), p_key: c.key, p_payload: { requestId: c.params.id, ...(c.body as object) } }),
  }),
  defineRoute('POST', '/requests/:id/cancel-review', {
    summary: 'Decide a cancellation review.', tag: 'Requests', access: 'active', idempotent: true,
    body: z.strictObject({ decision: z.enum(['approve', 'reject']), revision: z.int().min(1) }),
    async handler(c: RouteContext<{ decision: string; revision: number }>) {
      const proof = await c.proof('request.cancel_review', c.params.id as string, c.body.revision, { decision: c.body.decision });
      return c.rpc('request_cancel_review', { ...p(c), p_key: c.key, p_payload: { requestId: c.params.id, decision: c.body.decision }, p_proof: proof });
    },
  }),
  defineRoute('POST', '/requests/:id/complete', {
    summary: 'Complete a request once every task is verified.', tag: 'Requests', access: 'active', idempotent: true,
    handler: (c) => c.rpc('request_complete', { ...p(c), p_key: c.key, p_payload: { requestId: c.params.id } }),
  }),
  defineRoute('POST', '/requests/:id/ticket/link', {
    summary: 'Link a helpdesk ticket that was found by hand.', tag: 'Helpdesk', access: 'active', idempotent: true,
    body: z.strictObject({ externalRef: z.string().regex(/^[A-Za-z0-9#._:-]{1,64}$/), evidenceRef }),
    handler: (c) => c.rpc('ticket_link_manual', { ...p(c), p_key: c.key, p_payload: { requestId: c.params.id, ...(c.body as object) } }),
  }),
  defineRoute('POST', '/requests/:id/ticket/retry', {
    summary: 'Send the ticket again after confirming no ticket exists.', tag: 'Helpdesk', access: 'active', idempotent: true,
    body: z.strictObject({ confirmNoTicket: z.boolean(), evidenceRef: evidenceRef.optional() }),
    handler: (c) => c.rpc('ticket_retry', { ...p(c), p_key: c.key, p_payload: { requestId: c.params.id, ...(c.body as object) } }),
  }),

  // ---- attachments --------------------------------------------------------
  defineRoute('POST', '/requests/:id/files', {
    summary: 'Upload one PDF, PNG or JPEG into quarantine for scanning.', tag: 'Files', access: 'active', idempotent: true,
    raw: { types: FILE_TYPES, maxBytes: MAX_FILE },
    async handler(c) {
      if (!c.live) throw notFound();
      const mime = (c.request.headers.get('content-type') ?? '').split(';')[0]?.trim().toLowerCase() ?? '';
      let displayName: string;
      try {
        displayName = decodeURIComponent(c.request.headers.get('x-file-name') ?? '').normalize('NFC').trim();
      } catch {
        throw new HttpError(422, 'validation', 'displayName');
      }
      if (c.raw.byteLength === 0 || !looksLike(mime, c.raw)) throw new HttpError(422, 'validation', 'mime');
      const registered = await c.rpc<{ fileId: string; quarantineKey: string }>('file_register', {
        ...p(c), p_key: c.key,
        p_payload: { requestId: c.params.id, displayName, mime, sizeBytes: c.raw.byteLength, sha256: sha256Hex(c.raw) },
      });
      const stored = await storageUpload(c.config, await accessToken(c.config, c.live), registered.quarantineKey, mime, c.raw);
      if (!stored) {
        await c.rpc('file_discard', { ...p(c), p_payload: { fileId: registered.fileId } }).catch(() => undefined);
        throw new HttpError(503, 'unavailable', 'storage');
      }
      await c.rpc('file_uploaded', { ...p(c), p_payload: { fileId: registered.fileId } });
      return { fileId: registered.fileId, state: 'quarantined' };
    },
  }),
  defineRoute('POST', '/files/:id/discard', {
    summary: 'Remove an attachment that has not been released.', tag: 'Files', access: 'active',
    handler: (c) => c.rpc('file_discard', { ...p(c), p_payload: { fileId: c.params.id } }),
  }),
  defineRoute('GET', '/files/:id/content', {
    summary: 'Download a clean attachment. Checked again at read time.', tag: 'Files', access: 'active',
    async handler(c) {
      if (!c.live) throw notFound();
      const file = await c.rpc<{ storageKey: string; sha256: string; mime: string; displayName: string; sizeBytes: number }>(
        'file_authorise', { ...p(c), p_file_id: c.params.id });
      if (!(FILE_TYPES as readonly string[]).includes(file.mime)) throw notFound();
      const bytes = await storageDownload(c.config, await accessToken(c.config, c.live), file.storageKey, MAX_FILE);
      if (!bytes) throw notFound();
      if (bytes.byteLength !== file.sizeBytes || sha256Hex(bytes) !== file.sha256) {
        // The stored object is not the one that was scanned. Never serve it.
        await c.rpc('file_integrity_report', { ...p(c), p_payload: { fileId: c.params.id } }).catch(() => undefined);
        throw notFound();
      }
      return fileResponse(bytes, file.mime, file.displayName, c.correlationId);
    },
  }),
];
