// Company logos: IC Technology uploads one per company; that company's people see it in the
// portal. Only PNG, JPEG and WebP are accepted (an SVG can carry script), checked by their
// actual bytes rather than by what the upload claims to be.
import { z } from 'zod';
import { API_SECURITY_HEADERS } from '../../../shared/security-headers.ts';
import { HttpError, notFound } from '../http.ts';
import { defineRoute, type RouteContext } from '../router.ts';
import { companyScope } from './requests.ts';

export const LOGO_MAX_BYTES = 150 * 1024;
export const LOGO_TYPES = ['image/png', 'image/jpeg', 'image/webp'] as const;
export type LogoType = (typeof LOGO_TYPES)[number];

/** The image type the bytes really are, or null. */
export function sniffImage(bytes: Uint8Array): LogoType | null {
  const at = (i: number): number => bytes[i] ?? -1;
  const ascii = (from: number, text: string): boolean => [...text].every((ch, i) => at(from + i) === ch.charCodeAt(0));
  if ([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a].every((b, i) => at(i) === b)) return 'image/png';
  if (at(0) === 0xff && at(1) === 0xd8 && at(2) === 0xff) return 'image/jpeg';
  if (ascii(0, 'RIFF') && ascii(8, 'WEBP')) return 'image/webp';
  return null;
}

const upload = z.strictObject({
  contentType: z.enum(LOGO_TYPES),
  // Base64 of at most LOGO_MAX_BYTES, checked again after decoding.
  data: z.string().min(4).max(Math.ceil(LOGO_MAX_BYTES / 3) * 4).regex(/^[A-Za-z0-9+/]+={0,2}$/),
});

export const logoRoutes = [
  defineRoute('GET', '/companies/:id/logo', {
    access: 'user',
    query: z.strictObject({ v: z.string().regex(/^\d{1,20}$/).optional() }),
    async handler(c: RouteContext<unknown, { v?: string }>) {
      // People see their own company's logo only; staff see any.
      const companyId = companyScope(c.me, c.params.id, true) as string;
      const [row] = await c.db.query<{ logo: Buffer | null; logo_type: string | null; version: string | null }>(
        `select logo, logo_type, (extract(epoch from logo_updated_at) * 1000)::bigint::text as version
           from portal.companies where id = $1`,
        [companyId],
      );
      if (!row?.logo || !row.logo_type) throw notFound();
      const headers = new Headers(API_SECURITY_HEADERS);
      headers.set('Content-Type', row.logo_type);
      headers.set('Content-Length', String(row.logo.byteLength));
      headers.set('X-Correlation-Id', c.correlationId);
      // A versioned address never changes, so the browser may keep it; it stays private to this person.
      headers.set('Cache-Control', c.query.v && c.query.v === row.version ? 'private, max-age=31536000, immutable' : 'private, no-cache');
      headers.delete('Pragma');
      return new Response(new Uint8Array(row.logo), { status: 200, headers });
    },
  }),

  defineRoute('POST', '/admin/companies/:id/logo', {
    access: 'staff',
    body: upload,
    async handler(c: RouteContext<{ contentType: LogoType; data: string }>) {
      const bytes = Buffer.from(c.body.data, 'base64');
      if (bytes.byteLength === 0) throw new HttpError(422, 'validation', [{ field: 'logo', code: 'image_type' }]);
      if (bytes.byteLength > LOGO_MAX_BYTES) throw new HttpError(422, 'validation', [{ field: 'logo', code: 'image_size' }]);
      const actual = sniffImage(bytes);
      if (!actual) throw new HttpError(422, 'validation', [{ field: 'logo', code: 'image_type' }]);
      const rows = await c.db.query<{ version: string }>(
        `update portal.companies set logo = $2, logo_type = $3, logo_updated_at = now() where id = $1
         returning (extract(epoch from logo_updated_at) * 1000)::bigint::text as version`,
        [c.params.id, bytes, actual],
      );
      if (rows.length === 0) throw notFound();
      return { logoVersion: rows[0]?.version ?? null };
    },
  }),

  defineRoute('POST', '/admin/companies/:id/logo/remove', {
    access: 'staff',
    async handler(c: RouteContext) {
      const rows = await c.db.query(
        'update portal.companies set logo = null, logo_type = null, logo_updated_at = null where id = $1 returning id',
        [c.params.id],
      );
      if (rows.length === 0) throw notFound();
      return { logoVersion: null };
    },
  }),
];
