// The private attachment bucket, through the Storage REST API.
//
// This is the only place the service-role key is used. It is held inside the store this
// module builds and is sent to one host for three operations on one bucket: read an object,
// write a new object, delete an object. Object keys are accepted only in the two shapes
// the database issues (a quarantine key, or a released file's key), so the key cannot be
// pointed at anything else.
import { WorkerError } from './errors.ts';
import { FINAL_KEY, MAX_ATTACHMENT_BYTES, QUARANTINE_KEY } from './instructions.ts';
import { bytesBody, discardBody, readBytes, readJson, type FetchLike } from './net.ts';
import { type ObjectStore } from './types.ts';
import { isRecord } from './worker-api.ts';

export const ATTACHMENT_BUCKET = 'client-files';

export function isAttachmentKey(key: string): boolean {
  return QUARANTINE_KEY.test(key) || FINAL_KEY.test(key);
}

/** Older Storage versions answer "no such object" as HTTP 400 with the real status in the body. */
async function bodySays(response: Response, status: string, error: string): Promise<boolean> {
  const json = await readJson(response, 4096);
  if (!isRecord(json)) return false;
  return String(json.statusCode) === status || json.error === error;
}

export function createSupabaseObjectStore(options: {
  readonly fetch: FetchLike;
  /** Origin of the Supabase project, e.g. https://abc.supabase.co. */
  readonly baseUrl: string;
  readonly serviceKey: string;
}): ObjectStore {
  const fetchFn = options.fetch;
  const auth = { apikey: options.serviceKey, Authorization: `Bearer ${options.serviceKey}` };

  function url(key: string): string {
    if (!isAttachmentKey(key)) throw new WorkerError('storage_key_invalid');
    return `${options.baseUrl}/storage/v1/object/${ATTACHMENT_BUCKET}/${key.split('/').map(encodeURIComponent).join('/')}`;
  }

  return {
    async download(key, signal) {
      const response = await fetchFn(url(key), { method: 'GET', headers: auth, redirect: 'manual', ...(signal ? { signal } : {}) });
      if (response.status === 200) {
        const bytes = await readBytes(response, MAX_ATTACHMENT_BYTES);
        if (bytes === null) throw new WorkerError('object_too_large');
        return bytes;
      }
      if (response.status === 404 || (response.status === 400 && (await bodySays(response, '404', 'not_found')))) {
        await discardBody(response);
        return null;
      }
      await discardBody(response);
      throw new WorkerError(`storage_${response.status}`);
    },

    async upload(key, bytes, mime, signal) {
      const response = await fetchFn(url(key), {
        method: 'POST',
        // Never an overwrite: a released file is written once.
        headers: { ...auth, 'Content-Type': mime, 'x-upsert': 'false', 'Cache-Control': 'no-store' },
        body: bytesBody(bytes),
        redirect: 'manual',
        ...(signal ? { signal } : {}),
      });
      if (response.status === 200 || response.status === 201) {
        await discardBody(response);
        return 'created';
      }
      if (response.status === 409 || (response.status === 400 && (await bodySays(response, '409', 'Duplicate')))) {
        await discardBody(response);
        return 'exists';
      }
      await discardBody(response);
      throw new WorkerError(`storage_${response.status}`);
    },

    async remove(key, signal) {
      const response = await fetchFn(url(key), { method: 'DELETE', headers: auth, redirect: 'manual', ...(signal ? { signal } : {}) });
      if (response.status === 200 || response.status === 204) {
        await discardBody(response);
        return 'removed';
      }
      if (response.status === 404 || (response.status === 400 && (await bodySays(response, '404', 'not_found')))) {
        await discardBody(response);
        return 'missing';
      }
      await discardBody(response);
      throw new WorkerError(`storage_${response.status}`);
    },
  };
}
