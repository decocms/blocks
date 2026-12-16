/**
 * The decofile snapshot, shared by every isolate of a data center.
 *
 * A cold isolate used to read the whole `decofile:<id>` and its revision from KV, and
 * every isolate did it again after a publish: two billed reads each time. With the
 * polling reads shared (`@decocms/blocks/sdk/sharedRead`) those became most of what
 * some sites still paid for.
 *
 * The copy is addressed by revision, so it never goes stale: a publish changes the
 * revision, and with it the address. What comes back is hashed and used only when it
 * is that revision, so a truncated copy is a miss.
 */

import { djb2Hex } from "@decocms/blocks/sdk/djb2";
import type { SharedEntry } from "@decocms/blocks/sdk/sharedRead";

/** How long a data center may keep a copy. Only how soon an unused one goes away. */
const COPY_MAX_AGE_S = 86_400;

/** Deadline to find and read a copy (megabytes) before going to KV. Calibration knob. */
export const COPY_TIMEOUT_MS = 2_000;

/** Characters encoded at a time when writing a copy. */
const CHUNK = 256 * 1024;

async function bounded<T>(promise: Promise<T>): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), COPY_TIMEOUT_MS);
      }),
    ]);
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}

/** The raw snapshot of `revision` in this data center, or `undefined`. */
export function readSnapshotCopy(
  entry: SharedEntry,
  revision: string,
): Promise<string | undefined> {
  return bounded(
    (async () => {
      const hit = await entry.cache.match(entry.url);
      const raw = await hit?.text();
      return raw !== undefined && djb2Hex(raw) === revision ? raw : undefined;
    })(),
  );
}

/** Keeps `raw` for the data center. A failure only means no copy. */
export async function writeSnapshotCopy(entry: SharedEntry, raw: string): Promise<void> {
  try {
    await entry.cache.put(
      entry.url,
      new Response(encodeInChunks(raw), {
        headers: {
          "cache-control": `public, max-age=${COPY_MAX_AGE_S}`,
          "content-type": "application/json",
        },
      }),
    );
  } catch {
    // No copy: the next isolate reads KV.
  }
}

/** UTF-8 in chunks: a whole second copy of a 10 MB decofile, next to the text and the
 *  parsed blocks, is memory a cold isolate may not have. */
function encodeInChunks(text: string): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  let at = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (at >= text.length) return controller.close();
      let end = Math.min(at + CHUNK, text.length);
      // Never between the two halves of a surrogate pair: each alone encodes to U+FFFD.
      const last = text.charCodeAt(end - 1);
      if (end < text.length && last >= 0xd800 && last <= 0xdbff) end++;
      controller.enqueue(encoder.encode(text.slice(at, end)));
      at = end;
    },
  });
}
