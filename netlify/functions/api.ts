// Netlify Function: the same-origin API for the portal. All logic lives in ../gateway.
import type { Config, Context } from '@netlify/functions';
import { handle } from '../gateway/app.ts';

export default async function api(request: Request, context: Context): Promise<Response> {
  return handle(request, {
    clientIp: context.ip ?? null,
    waitUntil: (work) => context.waitUntil(work),
  });
}

export const config: Config = {
  path: '/api/*',
};
