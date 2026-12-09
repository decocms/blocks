/**
 * Request paths, bounded: what `recordServerRequest` keeps about the paths a
 * site serves without putting them on a metric label (see /next/telemetry).
 *
 * - `normalizePath` turns a request target into a short, query-free path
 *   with ids collapsed (`/p/12345/Camiseta` → `/p/:id/camiseta`).
 * - `PathSketch` is a per-isolate top-K (Space-Saving, K entries plus one
 *   `other` aggregate): count, summed duration, an approximate p95 from a
 *   small fixed histogram, 5xx count and cache hits, plus the template and
 *   page each path was served as. Memory is O(K) whatever the traffic.
 * - `TailSampler` decides which single requests are worth a full-path
 *   event: a 5xx, a request slower than its page's running p95, or an
 *   optional random sample, rate-limited per isolate.
 *
 * No runtime state here: `metrics.ts` owns the instances.
 */

/** Longest normalized path kept; longer ones end in `…`. */
export const MAX_PATH = 120;
/** Duration bounds (ms) of the per-entry histogram; one more bucket is "above". */
const MS_BOUNDS = [10, 25, 50, 100, 250, 500, 1_000, 2_500, 5_000, 10_000];

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const HEX = /^[0-9a-f]{16,}$/;
const DIGITS = /\d/g;
const EMAIL = /^[^@\s]+@[^@\s]+$/;

/**
 * A request target (`/p/123?x=1`, an absolute URL, or a `Request`'s `url`)
 * as a bounded, low-PII path: no origin, query or hash; lowercase; repeated
 * slashes collapsed; a segment that is (or is mostly) an id becomes `:id`, an
 * email-looking one `:email`; at most {@link MAX_PATH} characters.
 * Undecodable or empty input is `/`.
 */
export function normalizePath(target: string): string {
  let path = String(target ?? "");
  const scheme = /^[a-z][a-z0-9+.-]*:\/\/[^/?#]*/i.exec(path);
  if (scheme) path = path.slice(scheme[0].length);
  const cut = path.search(/[?#]/);
  if (cut !== -1) path = path.slice(0, cut);
  const segments: string[] = [];
  for (const raw of path.split("/")) {
    if (raw === "") continue;
    let segment: string;
    try {
      segment = decodeURIComponent(raw).toLowerCase();
    } catch {
      segment = raw.toLowerCase();
    }
    segments.push(collapse(segment));
  }
  const normalized = `/${segments.join("/")}`;
  return normalized.length > MAX_PATH ? `${normalized.slice(0, MAX_PATH - 1)}…` : normalized;
}

function collapse(segment: string): string {
  if (EMAIL.test(segment)) return ":email";
  if (UUID.test(segment) || HEX.test(segment)) return ":id";
  const digits = segment.match(DIGITS)?.length ?? 0;
  // A long run of digits (`12345`, `1234-5678`) or a token that's mostly digits.
  if (digits >= 4 && digits * 2 >= segment.replace(/[^a-z0-9]/g, "").length) return ":id";
  // Opaque tokens: long, no separators, letters and digits mixed.
  if (segment.length >= 24 && /\d/.test(segment) && !/[-_. ]/.test(segment)) return ":id";
  return segment;
}

/** One served request, as the sketch sees it. */
export interface PathSample {
  path: string;
  template: string;
  page: string;
  ms: number;
  status: number;
  hit: boolean;
}

interface Stats {
  count: number;
  sumMs: number;
  errors: number;
  hits: number;
  buckets: number[];
}

interface Entry extends Stats {
  path: string;
  template: string;
  page: string;
  /** Space-Saving's overestimate: the count inherited from the entry it replaced. */
  over: number;
}

/** What a flush hands to the event: one row per kept path, plus `other`. */
export interface SketchRow {
  path: string;
  template: string;
  page: string;
  /** Requests counted for the path (an upper bound: see `over`). */
  count: number;
  /** How much of `count` may belong to paths this one replaced. */
  over: number;
  sumMs: number;
  p95Ms: number;
  errors5xx: number;
  cacheHits: number;
}

function emptyStats(): Stats {
  return {
    count: 0,
    sumMs: 0,
    errors: 0,
    hits: 0,
    buckets: new Array(MS_BOUNDS.length + 1).fill(0),
  };
}

function add(stats: Stats, sample: PathSample): void {
  stats.count++;
  stats.sumMs += sample.ms;
  if (sample.status >= 500) stats.errors++;
  if (sample.hit) stats.hits++;
  stats.buckets[bucketOf(sample.ms)]++;
}

function bucketOf(ms: number): number {
  const index = MS_BOUNDS.findIndex((bound) => ms <= bound);
  return index === -1 ? MS_BOUNDS.length : index;
}

/** The upper bound of the bucket holding the 95th percentile (the last bound for "above"). */
function p95(buckets: number[], count: number): number {
  if (count === 0) return 0;
  const rank = Math.ceil(count * 0.95);
  let seen = 0;
  for (let i = 0; i < buckets.length; i++) {
    seen += buckets[i] ?? 0;
    if (seen >= rank) return MS_BOUNDS[Math.min(i, MS_BOUNDS.length - 1)] as number;
  }
  return MS_BOUNDS[MS_BOUNDS.length - 1] as number;
}

/**
 * Space-Saving top-K over normalized paths. `record` is O(1) for a kept path
 * and O(K) when a new path replaces the smallest entry; `drain` returns at
 * most K + 1 rows (the last is `other`: every request not counted under a
 * kept path) and starts a new window.
 */
export class PathSketch {
  readonly #k: number;
  #entries = new Map<string, Entry>();
  #total = emptyStats();

  constructor(k = 50) {
    this.#k = Math.max(1, Math.floor(k));
  }

  /** Paths currently kept (at most K). */
  get size(): number {
    return this.#entries.size;
  }

  record(sample: PathSample): void {
    add(this.#total, sample);
    let entry = this.#entries.get(sample.path);
    if (entry === undefined) {
      let over = 0;
      if (this.#entries.size >= this.#k) {
        let min: Entry | undefined;
        for (const candidate of this.#entries.values()) {
          if (min === undefined || candidate.count + candidate.over < min.count + min.over) {
            min = candidate;
          }
        }
        if (min !== undefined) {
          this.#entries.delete(min.path);
          over = min.count + min.over;
        }
      }
      entry = { ...emptyStats(), path: sample.path, template: "", page: "", over };
      this.#entries.set(sample.path, entry);
    }
    entry.template = sample.template;
    entry.page = sample.page;
    add(entry, sample);
  }

  /** The window's rows, busiest first, then `other`; resets the sketch. Empty when nothing was recorded. */
  drain(): SketchRow[] {
    if (this.#total.count === 0) return [];
    const entries = [...this.#entries.values()].sort(
      (a, b) => b.count + b.over - (a.count + a.over),
    );
    const other = this.#total;
    const rows: SketchRow[] = entries.map((e) => {
      other.count -= e.count;
      other.sumMs -= e.sumMs;
      other.errors -= e.errors;
      other.hits -= e.hits;
      e.buckets.forEach((n, i) => {
        other.buckets[i] = (other.buckets[i] ?? 0) - n;
      });
      return {
        path: e.path,
        template: e.template,
        page: e.page,
        count: e.count + e.over,
        over: e.over,
        sumMs: Math.round(e.sumMs),
        p95Ms: p95(e.buckets, e.count),
        errors5xx: e.errors,
        cacheHits: e.hits,
      };
    });
    if (other.count > 0) {
      rows.push({
        path: "other",
        template: "",
        page: "",
        count: other.count,
        over: 0,
        sumMs: Math.round(other.sumMs),
        p95Ms: p95(other.buckets, other.count),
        errors5xx: other.errors,
        cacheHits: other.hits,
      });
    }
    this.#entries = new Map();
    this.#total = emptyStats();
    return rows;
  }
}

/** Why a request was captured as a tail event. */
export type TailReason = "5xx" | "slow" | "sample";

export interface TailOptions {
  /** Most tail events per minute per isolate. */
  perMinute: number;
  /** Fraction (0–1) of other requests captured as `sample`; 0 is off. */
  sampleRate: number;
  /** Distinct keys with a running p95; beyond it, keys share one. */
  maxKeys?: number;
  /** Requests a key needs before `slow` applies. */
  minSamples?: number;
}

/**
 * Which requests become a full-path event. `slow` compares against the
 * key's running p95 (a decaying fixed-bucket histogram, so the estimate
 * follows the traffic and costs a few numbers per key).
 */
export class TailSampler {
  readonly #options: Required<TailOptions>;
  #histograms = new Map<string, { count: number; buckets: number[] }>();
  #windowStart = 0;
  #used = 0;

  constructor(options: TailOptions) {
    this.#options = { maxKeys: 200, minSamples: 20, ...options };
  }

  /** The reason to capture this request, or `undefined`. Updates the key's p95. */
  check(
    key: string,
    ms: number,
    status: number,
    now: number,
    random = Math.random,
  ): TailReason | undefined {
    let histogram = this.#histograms.get(key);
    if (histogram === undefined) {
      if (this.#histograms.size >= this.#options.maxKeys) key = "\u0000other";
      histogram = this.#histograms.get(key);
      if (histogram === undefined) {
        histogram = { count: 0, buckets: new Array(MS_BOUNDS.length + 1).fill(0) };
        this.#histograms.set(key, histogram);
      }
    }
    const slow =
      histogram.count >= this.#options.minSamples && ms > p95(histogram.buckets, histogram.count);
    histogram.count++;
    histogram.buckets[bucketOf(ms)]++;
    // Decay: halve once a key has seen enough, so the estimate tracks recent traffic.
    if (histogram.count >= 2_000) {
      histogram.count = 0;
      histogram.buckets = histogram.buckets.map((n) => {
        const half = Math.floor(n / 2);
        histogram.count += half;
        return half;
      });
    }
    const reason: TailReason | undefined =
      status >= 500
        ? "5xx"
        : slow
          ? "slow"
          : this.#options.sampleRate > 0 && random() < this.#options.sampleRate
            ? "sample"
            : undefined;
    if (reason === undefined) return undefined;
    if (now - this.#windowStart >= 60_000) {
      this.#windowStart = now;
      this.#used = 0;
    }
    if (this.#used >= this.#options.perMinute) return undefined;
    this.#used++;
    return reason;
  }
}
