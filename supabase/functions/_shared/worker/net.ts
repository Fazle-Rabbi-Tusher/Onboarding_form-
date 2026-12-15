// Small helpers around `fetch`. Web-standard APIs only.

/** The part of `fetch` the worker uses. Injected so tests never touch a real network. */
export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

/** `Uint8Array` as a request body, in one place (the DOM typings want a narrower buffer type). */
export function bytesBody(bytes: Uint8Array): NonNullable<RequestInit['body']> {
  return bytes as unknown as NonNullable<RequestInit['body']>;
}

/**
 * Reads a request or response body up to `maxBytes`. Returns null when the body is larger, so a
 * misbehaving server cannot make the worker hold an unbounded amount of memory.
 */
export async function readBytes(source: { readonly body: ReadableStream<Uint8Array> | null }, maxBytes: number): Promise<Uint8Array | null> {
  const body = source.body;
  if (body === null) return new Uint8Array(0);
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

/** Reads and parses a JSON body. Returns undefined when it is too large or not JSON. */
export async function readJson(response: Response, maxBytes = 1_048_576): Promise<unknown> {
  try {
    const bytes = await readBytes(response, maxBytes);
    if (bytes === null) return undefined;
    return JSON.parse(new TextDecoder().decode(bytes)) as unknown;
  } catch {
    return undefined;
  }
}

/** Lets the connection be reused without keeping anything of the body. */
export async function discardBody(response: Response): Promise<void> {
  try {
    await response.body?.cancel();
  } catch {
    // Nothing to do: the body is not needed.
  }
}
