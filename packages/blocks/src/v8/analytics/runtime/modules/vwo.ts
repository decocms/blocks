/** Adapter for VWO (Visual Website Optimizer) web experiments.
 *
 *  Same job as the deco adapter: read an experiment assignment the page already made and
 *  write it into our `exp` map, so every event a visitor fires carries which arm they are
 *  in. It does NOT run an experiment or decide a bucket -- VWO does that -- it only reports
 *  the decision VWO already took.
 *
 *  The hard difference from deco is TIMING, and it drives the whole shape of this file.
 *  deco's arm is in a cookie the origin set before any script ran, so it is on the very
 *  first event including the landing `$pageview`. VWO decides in the browser, ASYNchronously,
 *  after its own async script loads and buckets the visitor -- which can land after our
 *  `$pageview` has already flushed (core flushes the first event immediately). So two things:
 *
 *    1. `setExperiment` merges the arm into every FUTURE event (`cfg.x`), so scroll, custom
 *       events and the purchase all carry it even though the pageview could not.
 *    2. We fire ONE `$exposure` the moment an arm is known. `$exposure` is the reserved
 *       platform event for exactly this -- "this visitor was shown this experiment" -- and it
 *       guarantees the arm is recorded on at least one row per campaign even when the
 *       pageview went out before VWO was ready. The read side's `experimentResults` can use
 *       `$exposure` as its exposure event (see docs/RUNTIME_API.md).
 *
 *  KEY AND VARIANT. The experiment key is `vwo_<campaignId>` -- the id is stable and numeric,
 *  so it survives a campaign being renamed, and it cannot collide with a deco flag name. The
 *  variant is the slugged variation name VWO shows the visitor (`Control` -> `control`,
 *  `Variation 1` -> `variation-1`), which is what an analyst reads in a panel. Both are forced
 *  to the `exp` charset (`[a-z0-9_-]`, letter/digit first, <= expKeyLen): `normalizeExp` in the
 *  Worker DROPS a key or value that does not match rather than coercing it, so a raw name with
 *  a space or capital would be silently lost. Slugging here is what makes it arrive.
 */
import { LIMITS } from "../../shared/contract.ts";

type VwoCampaign = {
  id?: string | number;
  ready?: boolean;
  status?: string;
  type?: string;
  comb_n?: Record<string, string>;
  combination_chosen?: string | number;
};

/** To the `exp` charset: lowercase, non-`[a-z0-9_-]` to a hyphen, trimmed to a letter/digit
 *  start, capped at `expKeyLen`. Returns "" when nothing usable survives, which the caller
 *  treats as "do not record". */
const slug = (raw: unknown): string =>
  String(raw ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^[^a-z0-9]+/, "")
    .replace(/-+$/g, "")
    .slice(0, LIMITS.expKeyLen);

/** VWO campaign types that are an EXPERIMENT -- an A/B, a split URL, a visual A/B or a
 *  multivariate test. VWO also keeps non-tests in `_vwo_exp` (surveys, personalization/deploy,
 *  feature rollouts), and those have a `combination_chosen` too; recording them would spend the
 *  visitor's eight `exp` slots on things that are not arms and show them in the experiments
 *  panel as if they were. An allowlist, not a `SURVEY` denylist, so a type we have not seen is
 *  excluded rather than let through. */
const TEST_TYPES = new Set(["VISUAL_AB", "SPLIT_URL", "VISUAL", "MVT"]);

/** Whether a campaign is a test worth recording. When VWO sets `type` (modern SmartCode always
 *  does) the allowlist decides. Older installs may omit it, so a campaign with two or more
 *  variations is treated as a test and a single-combination entry -- a deploy or personalization
 *  -- is not. */
const isTest = (c: VwoCampaign): boolean =>
  c.type ? TEST_TYPES.has(c.type) : !!c.comb_n && Object.keys(c.comb_n).length >= 2;

window.__dqRegister?.((enqueue, api: Record<string, unknown>) => {
  const setExperiment = api.setExperiment as ((k: string, v: string) => void) | undefined;
  if (!setExperiment) return;

  // Campaigns already written, so a campaign that attaches once is recorded once however many
  // times we scan. VWO keeps `_vwo_exp` populated for the whole page load, and we re-read it on
  // every poll tick and on its own events, so without this a visitor would get a duplicate
  // `$exposure` per tick.
  const recorded = new Set<string>();

  const scan = () => {
    const exp = (globalThis as any).window?._vwo_exp as Record<string, VwoCampaign> | undefined;
    if (!exp || typeof exp !== "object") return;

    let found = false;
    for (const id in exp) {
      const c = exp[id];
      if (!c || typeof c !== "object") continue;
      // Not ready, not running, or not a test: skip. A `ready`/`status` that is absent is an
      // older VWO that does not set it and is kept; `isTest` is an allowlist, so an unknown type
      // is excluded rather than let through.
      if (c.ready === false) continue;
      if (c.status && c.status !== "RUNNING") continue;
      if (!isTest(c)) continue;

      const chosen = c.combination_chosen;
      // No chosen combination means the visitor was NOT bucketed into this campaign. Recording
      // it would invent an arm nobody was shown.
      if (chosen === undefined || chosen === null || chosen === "") continue;

      const key = "vwo_" + slug(c.id ?? id);
      if (key === "vwo_" || recorded.has(key)) continue;

      const name = c.comb_n ? c.comb_n[String(chosen)] : undefined;
      const variant = slug(name) || slug("v" + String(chosen));
      if (!variant) continue;

      // Respect the shared `exp` budget. `normalizeExp` keeps only the first `expEntries` (8)
      // keys in insertion order and silently drops the rest. Our arms are always appended AFTER
      // deco's keys, which it writes synchronously at register (both arms of every flag, plus
      // `storefront`), so on a site with eight or more deco keys it is the VWO arm that would be
      // the one dropped. An arm that cannot land must not also fire a `$exposure` that does not
      // carry it -- that row would claim an exposure the warehouse has no arm for. Skip it, and
      // mark it recorded so we do not retry it every 100 ms.
      const current = (api.x as Record<string, string> | undefined) ?? {};
      if (!(key in current) && Object.keys(current).length >= LIMITS.expEntries) {
        recorded.add(key);
        continue;
      }

      setExperiment(key, variant);
      recorded.add(key);
      found = true;
    }

    // One `$exposure` per tick that discovered a new arm, carrying whatever `setExperiment`
    // has accumulated in `cfg.x` -- so the row lands with every VWO arm known so far, not just
    // the one that triggered it.
    if (found) enqueue("$exposure", {});
  };

  // VWO loads async and buckets after its script runs, so a single read at register time almost
  // always finds nothing. Poll like the deco adapter polls for the event bus: cheap, bounded,
  // and it keeps scanning because campaigns can attach at different times. Ten seconds is the
  // same ceiling -- a page that has not bucketed by then does not have VWO on it.
  scan();
  let tries = 0;
  const iv = setInterval(() => {
    scan();
    if (++tries >= 100) clearInterval(iv);
  }, 100);

  // Belt and braces: the modern VWO async queue fires `onVariationApplied` when it buckets a
  // visitor. Re-scanning on it records the arm immediately instead of on the next poll tick,
  // which matters on a fast decision that still beats the next 100 ms. An unknown event pushed
  // to the queue is ignored by VWO, and the whole thing is wrapped because a site without the
  // modern queue must not throw.
  try {
    const VWO = ((globalThis as any).window.VWO = (globalThis as any).window.VWO || []);
    VWO.push?.(["onVariationApplied", scan]);
  } catch {
    // A VWO shape we cannot hook is still covered by the poll above.
  }
});
