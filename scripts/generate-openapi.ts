// npm run openapi
//
// Writes docs/openapi.json (OpenAPI 3.1) from the gateway's own route table, so the
// description cannot drift from what the gateway accepts. Request bodies and query strings
// come from the same zod schemas the gateway validates with; responses are described as
// generic objects apart from the shared error shape.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { COOKIE_NAME } from '../netlify/gateway/http.ts';
import type { Route } from '../netlify/gateway/router.ts';
import { ROUTES } from '../netlify/gateway/routes/index.ts';
import { ROOT } from './lib/local.ts';

type Json = Record<string, unknown>;

const ERROR_STATUSES = {
  400: 'Bad request: malformed JSON, unexpected query parameters or a missing Idempotency-Key.',
  401: 'Not signed in, or the session has ended. The session cookie is cleared.',
  403: 'Forbidden: wrong origin, missing or wrong X-CSRF-Token, or not permitted.',
  404: 'Not found, or not visible to this person.',
  409: 'Conflict with the current state, or an Idempotency-Key reused with a different body.',
  422: 'Validation failed. `error.fields` lists each problem.',
  429: 'Too many attempts. See the Retry-After header.',
} as const;

function jsonSchema(schema: z.ZodType): Json {
  const out = z.toJSONSchema(schema, { target: 'draft-2020-12', io: 'input', unrepresentable: 'any' }) as Json;
  delete out.$schema;
  return out;
}

function headerParam(name: string, description: string, required: boolean, schema: Json): Json {
  return { name, in: 'header', required, description, schema };
}

const HEADER_REFS = {
  csrf: { $ref: '#/components/parameters/CsrfToken' },
  idempotency: { $ref: '#/components/parameters/IdempotencyKey' },
  company: { $ref: '#/components/parameters/PortalCompany' },
  context: { $ref: '#/components/parameters/PortalContext' },
};

function queryParams(route: Route): Json[] {
  if (!route.query) return [];
  const schema = jsonSchema(route.query);
  const properties = (schema.properties ?? {}) as Record<string, Json>;
  const required = new Set((schema.required ?? []) as string[]);
  return Object.entries(properties).map(([name, value]) => ({ name, in: 'query', required: required.has(name), schema: value }));
}

function operation(route: Route): Json {
  const names = route.names;
  const parameters: Json[] = names.map((name) => ({ name, in: 'path', required: true, schema: { type: 'string', format: 'uuid' } }));
  parameters.push(...queryParams(route));
  if (route.method === 'POST') parameters.push(HEADER_REFS.csrf);
  if (route.idempotent) parameters.push(HEADER_REFS.idempotency);
  if (route.access === 'active') parameters.push(HEADER_REFS.company, HEADER_REFS.context);

  const op: Json = {
    operationId: `${route.method.toLowerCase()}${route.path.replace(/[/:-](\w)/g, (_m, c: string) => c.toUpperCase()).replace(/[^A-Za-z0-9]/g, '')}`,
    summary: route.summary,
    tags: [route.tag],
    'x-portal-access': route.access,
    security: route.access === 'public' ? [{}, { sessionCookie: [] }] : [{ sessionCookie: [] }],
  };
  if (route.idempotent) op['x-portal-idempotent'] = true;
  if (route.passive) op['x-portal-passive'] = true;
  if (parameters.length > 0) op.parameters = parameters;

  if (route.method === 'POST') {
    if (route.raw) {
      op.requestBody = {
        required: true,
        description: `Raw upload, at most ${route.raw.maxBytes} bytes.`,
        content: Object.fromEntries(route.raw.types.map((type) => [type, { schema: { type: 'string', contentMediaType: type } }])),
      };
    } else {
      op.requestBody = {
        required: true,
        content: { 'application/json': { schema: route.body ? jsonSchema(route.body) : { type: 'object', additionalProperties: false } } },
      };
    }
  }

  const responses: Json = {
    200: { description: 'Success.', content: { 'application/json': { schema: { type: 'object' } } } },
  };
  for (const status of Object.keys(ERROR_STATUSES)) responses[status] = { $ref: `#/components/responses/Error${status}` };
  op.responses = responses;
  return op;
}

function build(routes: readonly Route[]): Json {
  const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as { version: string; description?: string };
  const paths: Record<string, Json> = {};
  for (const route of routes) {
    const path = route.path.replace(/:([A-Za-z]+)/g, '{$1}');
    paths[path] ??= {};
    (paths[path] as Json)[route.method.toLowerCase()] = operation(route);
  }
  const tags = [...new Set(routes.map((r) => r.tag))].map((name) => ({ name }));

  const errorResponses = Object.fromEntries(
    Object.entries(ERROR_STATUSES).map(([status, description]) => [
      `Error${status}`,
      {
        description,
        headers: {
          'X-Correlation-Id': { schema: { type: 'string', format: 'uuid' } },
          ...(status === '429' ? { 'Retry-After': { schema: { type: 'integer', minimum: 0 } } } : {}),
        },
        content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } },
      },
    ]),
  );

  return {
    openapi: '3.1.0',
    info: {
      title: 'IC Technology client portal API',
      version: pkg.version,
      description: `${pkg.description ?? ''}\n\nGenerated from the gateway route table by \`npm run openapi\`. Do not edit by hand.`,
    },
    servers: [{ url: '/api', description: 'Same origin as the portal. No cross-origin access is offered.' }],
    tags,
    paths,
    components: {
      securitySchemes: {
        sessionCookie: {
          type: 'apiKey',
          in: 'cookie',
          name: COOKIE_NAME,
          description: 'Opaque server-side session handle. Secure, HttpOnly, SameSite=Strict, no expiry.',
        },
      },
      parameters: {
        CsrfToken: headerParam('X-CSRF-Token', 'Request-forgery token from the latest session response. Required on every POST once a session exists.', false, { type: 'string', pattern: '^[A-Za-z0-9_-]{43}$' }),
        IdempotencyKey: headerParam('Idempotency-Key', 'Client-generated key; a repeat with the same body replays the first result.', true, { type: 'string', pattern: '^[A-Za-z0-9_-]{16,128}$' }),
        PortalCompany: headerParam('X-Portal-Company', 'The company this tab believes is current. Checked against the session; a stale tab is refused.', false, { type: 'string', format: 'uuid' }),
        PortalContext: headerParam('X-Portal-Context', 'The context version this tab last saw.', false, { type: 'string', pattern: '^[0-9]{1,9}$' }),
      },
      schemas: {
        Error: {
          type: 'object',
          required: ['error', 'correlationId'],
          additionalProperties: false,
          properties: {
            error: {
              type: 'object',
              required: ['code'],
              additionalProperties: false,
              properties: {
                code: { type: 'string', examples: ['validation', 'forbidden', 'not_found'] },
                detail: { type: 'string', pattern: '^[A-Za-z0-9_.:-]{1,64}$' },
                fields: {
                  type: 'array',
                  items: {
                    type: 'object',
                    required: ['field', 'code'],
                    properties: { field: { type: 'string' }, code: { type: 'string' } },
                  },
                },
              },
            },
            correlationId: { type: 'string', format: 'uuid' },
          },
        },
      },
      responses: errorResponses,
    },
  };
}

const document = build(ROUTES);
const outDir = join(ROOT, 'docs');
mkdirSync(outDir, { recursive: true });
const target = join(outDir, 'openapi.json');
writeFileSync(target, `${JSON.stringify(document, null, 2)}\n`);
const operations = Object.values(document.paths as Record<string, Json>).reduce((n, item) => n + Object.keys(item).length, 0);
console.log(`Wrote docs/openapi.json: ${ROUTES.length} routes, ${Object.keys(document.paths as Json).length} paths, ${operations} operations.`);
