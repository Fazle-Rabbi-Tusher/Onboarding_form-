// Licence inventory, catalogue and the employee directory.
import { z } from 'zod';
import { CsvError, parseStockCsv } from '../../../shared/csv.ts';
import { sha256Hex } from '../crypto.ts';
import { HttpError } from '../http.ts';
import { defineRoute, type Route, type RouteContext } from '../router.ts';

const id = z.uuid();
const p = (c: RouteContext): Record<string, unknown> => ({ p_ctx: c.ctx });
const count = z.int().min(0).max(9_999_999);

const movementBody = z.strictObject({
  kind: z.enum(['baseline', 'verify', 'capacity_change', 'correction', 'link_existing', 'dispute_open', 'dispute_resolve']),
  productId: id,
  expectedVersion: z.int().min(0),
  reason: z.string().min(3).max(300),
  contracted: count.optional(),
  assignable: count.optional(),
  used: count.optional(),
  employeeId: id.optional(),
  reasonCode: z.string().regex(/^[a-z_]{2,40}$/).optional(),
  resolution: z.string().regex(/^[a-z_]{2,40}$/).optional(),
});

const productBody = z.strictObject({
  id: id.optional(),
  vendor: z.string().min(1).max(80),
  sku: z.string().min(1).max(80),
  name: z.string().min(1).max(120),
  category: z.enum(['microsoft365', 'codetwo', 'bluebeam', 'adobe', 'autodesk', 'custom']),
  model: z.enum(['seat', 'usage', 'unlimited']),
  currency: z.string().regex(/^[A-Z]{3}$/).optional(),
  unitPrice: z.number().min(0).max(1_000_000).nullable().optional(),
  renewalDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(),
  freshnessDays: z.int().min(1).max(366).optional(),
  requestable: z.boolean().optional(),
  active: z.boolean().optional(),
  expectedVersion: z.int().min(0),
});

const employeeBody = z.strictObject({
  id: id.optional(),
  employeeRef: z.string().min(1).max(40),
  givenName: z.string().min(1).max(80),
  familyName: z.string().min(1).max(80),
  workEmail: z.string().max(254).nullable().optional(),
  jobTitle: z.string().max(120).nullable().optional(),
  department: z.string().max(120).nullable().optional(),
  state: z.enum(['pending_start', 'active', 'leaving', 'left']).optional(),
  expectedVersion: z.int().min(0),
});

export const stockRoutes: Route[] = [
  defineRoute('GET', '/stock', {
    summary: 'Licence position per product. Availability appears only when usage is verified.', tag: 'Inventory', access: 'active',
    handler: (c) => c.rpc('stock_list', p(c)),
  }),
  defineRoute('GET', '/stock/:id', {
    summary: 'Named holders and movement history for one product.', tag: 'Inventory', access: 'active',
    handler: (c) => c.rpc('stock_detail', { ...p(c), p_product_id: c.params.id }),
  }),
  defineRoute('POST', '/stock/movements', {
    summary: 'Record a verified stock movement. Bound to the exact content.', tag: 'Inventory', access: 'active', idempotent: true,
    body: movementBody,
    async handler(c: RouteContext<z.infer<typeof movementBody>>) {
      const proof = await c.proof('stock.movement', c.body.productId, null, c.body);
      return c.rpc('stock_movement', { ...p(c), p_key: c.key, p_payload: c.body, p_proof: proof });
    },
  }),
  defineRoute('POST', '/stock/imports', {
    summary: 'Preview a licence CSV. Nothing changes until the preview is confirmed.', tag: 'Inventory', access: 'active',
    raw: { types: ['text/csv'], maxBytes: 256 * 1024 },
    async handler(c) {
      let text: string;
      try {
        text = new TextDecoder('utf-8', { fatal: true }).decode(c.raw);
      } catch {
        throw new HttpError(422, 'validation', '[{"field":"file","code":"encoding"}]');
      }
      let rows;
      try {
        rows = parseStockCsv(text);
      } catch (error) {
        if (error instanceof CsvError) {
          throw new HttpError(422, 'validation', JSON.stringify([{ field: 'file', code: error.code, line: error.line }]));
        }
        throw error;
      }
      return c.rpc('stock_import_preview', { ...p(c), p_payload: { fileHash: sha256Hex(c.raw), rows } });
    },
  }),
  defineRoute('POST', '/stock/imports/:id/confirm', {
    summary: 'Apply a previewed import exactly as previewed.', tag: 'Inventory', access: 'active', idempotent: true,
    async handler(c) {
      const proof = await c.proof('stock.import_confirm', c.params.id as string, null, { batchId: c.params.id });
      return c.rpc('stock_import_confirm', { ...p(c), p_key: c.key, p_payload: { batchId: c.params.id }, p_proof: proof });
    },
  }),
  defineRoute('POST', '/stock/refresh', {
    summary: 'Queue a read-only refresh from the vendor source.', tag: 'Inventory', access: 'active',
    body: z.strictObject({ productId: id }),
    handler: (c) => c.rpc('stock_refresh', { ...p(c), p_payload: c.body }),
  }),
  defineRoute('GET', '/stock-source', {
    summary: 'The company\'s vendor licence source settings.', tag: 'Inventory', access: 'active',
    handler: (c) => c.rpc('stock_source_get', p(c)),
  }),
  defineRoute('POST', '/stock-source', {
    summary: 'Enable or disable the read-only vendor source. Secrets are named, never sent.', tag: 'Inventory', access: 'active',
    body: z.strictObject({
      state: z.enum(['enabled', 'disabled']),
      tenantRef: z.uuid().nullable().optional(),
      secretRef: z.string().regex(/^[A-Za-z0-9_-]{3,64}$/).nullable().optional(),
      consentRecorded: z.boolean().optional(),
    }),
    async handler(c: RouteContext<Record<string, unknown>>) {
      const proof = await c.proof('stock.source', c.ctx.companyId, null, c.body);
      return c.rpc('stock_source_set', { ...p(c), p_payload: c.body, p_proof: proof });
    },
  }),

  defineRoute('GET', '/products', {
    summary: 'The company\'s software catalogue.', tag: 'Inventory', access: 'active',
    query: z.strictObject({ includeInactive: z.enum(['true', 'false']).optional() }),
    handler: (c: RouteContext<unknown, { includeInactive?: string }>) =>
      c.rpc('products_list', { ...p(c), p_include_inactive: c.query.includeInactive === 'true' }),
  }),
  defineRoute('POST', '/products', {
    summary: 'Add or change a catalogue product.', tag: 'Inventory', access: 'active', body: productBody,
    handler: (c: RouteContext<z.infer<typeof productBody>>) => {
      const { expectedVersion, ...payload } = c.body;
      return c.rpc('product_upsert', { ...p(c), p_payload: payload, p_expected_version: expectedVersion });
    },
  }),
  defineRoute('POST', '/products/:id/source', {
    summary: 'Link a product to the vendor\'s SKU for read-only totals.', tag: 'Inventory', access: 'active',
    body: z.strictObject({ source: z.enum(['manual', 'graph']), externalSkuId: z.uuid().nullable().optional(), expectedVersion: z.int().min(0) }),
    handler: (c: RouteContext<{ source: string; externalSkuId?: string | null; expectedVersion: number }>) =>
      c.rpc('product_source_set', {
        ...p(c),
        p_payload: { productId: c.params.id, source: c.body.source, externalSkuId: c.body.externalSkuId ?? null },
        p_expected_version: c.body.expectedVersion,
      }),
  }),

  defineRoute('GET', '/employees', {
    summary: 'Search the employee directory (staff with directory access only).', tag: 'Inventory', access: 'active',
    query: z.strictObject({ query: z.string().min(2).max(80) }),
    handler: (c: RouteContext<unknown, { query: string }>) => c.rpc('employees_search', { ...p(c), p_query: c.query.query }),
  }),
  defineRoute('POST', '/employees', {
    summary: 'Add or change a directory entry.', tag: 'Inventory', access: 'active', body: employeeBody,
    handler: (c: RouteContext<z.infer<typeof employeeBody>>) => {
      const { expectedVersion, ...payload } = c.body;
      return c.rpc('employee_upsert', { ...p(c), p_payload: payload, p_expected_version: expectedVersion });
    },
  }),
];
