// The HTTP face of the worker, kept here so the Edge Function entry point stays a few
// lines of wiring. Web-standard Request and Response only.
//
//   POST only. Anything else: 405, empty body.
//   Authorization: Bearer <WORKER_SHARED_SECRET>, compared in constant time.
//     Missing or wrong: 401, empty body. Nothing about the request is echoed.
//   Body: {"task":"tick"|"hourly"|"daily"}. Anything else: 400.
//   Answer: a small JSON summary of counts and codes.
import { constantTimeEqual } from './crypto.ts';
import { safeErrorCode } from './errors.ts';
import { type Logger } from './logger.ts';
import { readBytes } from './net.ts';
import { type RunSummary } from './run.ts';
import { isWorkerTask, type WorkerTask } from './types.ts';
import { isRecord } from './worker-api.ts';

const BASE_HEADERS: Readonly<Record<string, string>> = {
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
};

function empty(status: number, extra: Record<string, string> = {}): Response {
  return new Response(null, { status, headers: { ...BASE_HEADERS, ...extra } });
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...BASE_HEADERS, 'Content-Type': 'application/json; charset=utf-8' },
  });
}

export interface WorkerHttpOptions {
  /** At least 32 characters; checked by `parseSharedSecret` before this is ever called. */
  readonly sharedSecret: string;
  readonly run: (task: WorkerTask) => Promise<RunSummary>;
  readonly logger: Logger;
}

export async function handleWorkerRequest(request: Request, options: WorkerHttpOptions): Promise<Response> {
  if (request.method !== 'POST') return empty(405, { Allow: 'POST' });

  // The comparison always runs, with an impossible value when no bearer token was sent,
  // so a missing header and a wrong secret take the same path.
  const header = request.headers.get('authorization') ?? '';
  const presented = /^Bearer [\x21-\x7e]{1,1024}$/.test(header) ? header.slice(7) : '';
  const matches = await constantTimeEqual(presented, options.sharedSecret);
  if (options.sharedSecret.length < 32 || presented === '' || !matches) return empty(401);

  let task: unknown;
  try {
    const bytes = await readBytes(request, 1024);
    const parsed: unknown = bytes === null ? null : JSON.parse(new TextDecoder().decode(bytes));
    task = isRecord(parsed) && Object.keys(parsed).length === 1 ? parsed.task : undefined;
  } catch {
    task = undefined;
  }
  if (!isWorkerTask(task)) return json(400, { ok: false, error: 'bad_request' });

  try {
    const summary = await options.run(task);
    return json(200, summary);
  } catch (error) {
    // `runTask` does not throw; this is for a failure while building its dependencies.
    const code = safeErrorCode(error);
    options.logger.log('error', 'run_crashed', { task, errorCode: code });
    return json(500, { ok: false, task, error: code });
  }
}
