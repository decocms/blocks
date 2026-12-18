// The header matrix against the built app on workerd (`vite preview` runs the
// Worker in Miniflare): run `bun run build && bun run smoke`. A local draft
// server answers the draft pointer's folder (a loopback host, which the CMS accepts by
// default); any other draft there is gone (404). Exits non-zero on the first
// difference.
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { readdirSync, readFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { toJSONAsync } from "seroval";

const PORT = Number(process.env.SMOKE_PORT ?? 8811);
const DRAFT_PORT = PORT + 1;
const BASE = `http://127.0.0.1:${PORT}`;
const POINTER = `127.0.0.1:${DRAFT_PORT}/drafts/main/index.json@v1`;
const GONE_POINTER = `127.0.0.1:${DRAFT_PORT}/drafts/gone/index.json@v1`;

const draftServer = createServer((req, res) => {
  // The draft folder's index (an empty draft); any other draft is gone.
  if (req.url !== "/drafts/main/index.json") return void res.writeHead(404).end("not found");
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({ names: [] }));
});
await new Promise((resolve) => draftServer.listen(DRAFT_PORT, "127.0.0.1", resolve));
const PHONE = "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) Mobile/15E148";

const server = spawn("npx", ["vite", "preview", "--host", "127.0.0.1", "--port", String(PORT), "--strictPort"], {
  stdio: ["ignore", "pipe", "pipe"],
  detached: true,
});
let log = "";
server.stdout.on("data", (d) => (log += d));
server.stderr.on("data", (d) => (log += d));

const failures = [];
function check(name, ok, detail = "") {
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok ? "" : `  ${detail}`}`);
  if (!ok) failures.push(name);
}

async function get(path, init = {}) {
  return fetch(`${BASE}${path}`, { redirect: "manual", ...init });
}

try {
  for (let i = 0; ; i++) {
    try {
      await get("/deco/_liveness");
      break;
    } catch {
      if (i > 120) throw new Error(`vite preview did not start:\n${log}`);
      await sleep(500);
    }
  }

  const live = await get("/deco/_liveness");
  check("liveness answers OK", live.status === 200 && (await live.text()) === "OK");
  for (const path of ["/deco/meta", "/live/_meta", "/.decofile", "/deco/widgets/Hotspots", "/deco/widgets/hotspots/x"]) {
    check(`${path} is 404`, (await get(path)).status === 404);
  }

  // A site widget's page: the app's route renders WidgetHost, for the deco Editor's frame alone.
  const widget = await get("/deco/widgets/hotspots");
  const widgetBody = await widget.text();
  check("a widget's page renders the app's route", widget.status === 200 && widgetBody.includes('data-deco-widget="hotspots"'), widget.status);
  check(
    "a widget's page is never stored or indexed",
    widget.headers.get("cache-control") === "private, no-cache, no-store, must-revalidate" &&
      widget.headers.get("cdn-cache-control") === "no-store" &&
      widget.headers.get("x-robots-tag") === "noindex" &&
      !widget.headers.has("x-cache"),
    `${widget.headers.get("cache-control")} ${widget.headers.get("x-robots-tag")} ${widget.headers.get("x-cache")}`,
  );
  check(
    "only Studio and the editor may frame a widget's page",
    (widget.headers.get("content-security-policy") ?? "").startsWith("frame-ancestors 'self' https://studio.decocms.com") &&
      (widget.headers.get("content-security-policy") ?? "").includes("https://editor.decocms.com") &&
      !widget.headers.has("x-frame-options"),
    widget.headers.get("content-security-policy"),
  );
  check("a widget's page sets no visitor cookie", !(widget.headers.get("set-cookie") ?? "").includes("deco_vid="));

  const first = await get("/summer-shirt/p");
  const body = await first.text();
  check("a page renders", first.status === 200 && body.includes("Summer shirt"), first.status);
  check(
    "Studio may frame it, nothing else does",
    (first.headers.get("content-security-policy") ?? "").startsWith(
      "frame-ancestors 'self' https://studio.decocms.com",
    ) && !first.headers.has("x-frame-options"),
    first.headers.get("content-security-policy"),
  );
  check("security headers", first.headers.get("x-content-type-options") === "nosniff");
  check("product profile", first.headers.get("x-cache-profile") === "product");
  check(
    "the cache version is <build>.<revision>",
    /^[0-9a-f]{12}\.[0-9a-f]+$/.test(first.headers.get("x-cache-version") ?? ""),
    first.headers.get("x-cache-version"),
  );
  check("the CDN never keeps a document", first.headers.get("cdn-cache-control") === "no-store");
  check("the document mounts the Studio bridge", body.includes('data-site="tanstack-worker-smoke"'));
  const token = body.match(/window\.__DECO_CSEG="([0-9a-f]{8})"/)?.[1];
  check("the document publishes its CDN segment token", Boolean(token), "no __DECO_CSEG");
  check("data-theme=light", body.includes('data-theme="light"'));
  const visitorCookies = (res) => res.headers.getSetCookie().filter((c) => c.startsWith("deco_vid="));
  const [visitorCookie, ...moreVisitorCookies] = visitorCookies(first);
  check(
    "a first visit gets the visitor's cookie, once",
    /^deco_vid=[^;]+; Path=\/; Max-Age=31536000; SameSite=Lax/.test(visitorCookie ?? "") &&
      moreVisitorCookies.length === 0,
    first.headers.getSetCookie().join(" | "),
  );
  check("the visitor reaches the page's A/B test (promo-copy, 100%)", body.includes("Free shipping on every order"));
  check(
    "each section renders in its <section data-manifest-key>, as its view: no edit controls outside the editor",
    body.includes('<section data-manifest-key="promo-banner">') &&
      body.includes('<section data-manifest-key="product-hero">') &&
      !body.includes("data-deco-edit-root"),
  );
  check("the document mounts the edit host (it answers only a trusted editor's frame)", body.includes("data-deco-edit-host"));
  const returning = await get("/summer-shirt/p", { headers: { cookie: (visitorCookie ?? "").split(";")[0] } });
  await returning.text();
  check("a returning visitor gets no new cookie", visitorCookies(returning).length === 0, returning.headers.getSetCookie().join(" | "));

  const second = await get("/summer-shirt/p");
  await second.text();
  check(
    "the second request is served by the edge cache",
    second.headers.get("x-cache") === "HIT",
    `${first.headers.get("x-cache")} then ${second.headers.get("x-cache")}`,
  );
  const phone = await get("/summer-shirt/p", { headers: { "user-agent": PHONE } });
  await phone.text();
  check("another device has its own entry", phone.headers.get("x-cache-segment") === "device=mobile");

  const redirect = await get("/old-products/summer-shirt?color=red");
  check(
    "a CMS redirect answers before the app",
    redirect.status === 301 && redirect.headers.get("location") === "/summer-shirt/p?color=red",
    `${redirect.status} ${redirect.headers.get("location")}`,
  );

  const empty = await get("/summer-shirt/p?q=");
  await empty.text();
  check("an empty query value is not redirected away (v7 #646)", empty.status === 200, empty.status);

  // The payload TanStack's client sends (seroval JSON), for a client-side navigation to the page.
  const payload = encodeURIComponent(
    JSON.stringify(await toJSONAsync({ data: { href: "/summer-shirt/p" } })),
  );
  const fnHeaders = { "x-tsr-serverfn": "true", "sec-fetch-dest": "empty" };
  // The page loader's server-function id, from the client bundle (`.handler(<rpc>("<id>"))`).
  const assets = new URL("./dist/client/assets/", import.meta.url);
  const fnId = readdirSync(assets)
    .map((f) => readFileSync(new URL(f, assets), "utf-8").match(/handler\(\w+\(`([0-9a-f]{64})`\)\)/)?.[1])
    .find(Boolean);
  check("the page loader's server function is in the client bundle", Boolean(fnId));
  const fnPath = fnId && `/_serverFn/${fnId}`;
  if (fnPath) {
    const fn = await get(`${fnPath}?payload=${payload}&__cseg=${token}`, { headers: fnHeaders });
    await fn.text();
    check(
      "navigation data with the page's token may be kept by the CDN",
      fn.headers.get("cdn-cache-control")?.startsWith("public"),
      fn.headers.get("cdn-cache-control"),
    );
    const forged = await get(`${fnPath}?payload=${payload}&__cseg=deadbeef`, { headers: fnHeaders });
    await forged.text();
    check("a forged token keeps no-store", forged.headers.get("cdn-cache-control") === "no-store");
  }

  const draft = await get(`/summer-shirt/p?__draft=${encodeURIComponent(POINTER)}`);
  const draftBody = await draft.text();
  check("a draft never reaches the site's page cache", !draft.headers.has("x-cache"), draft.headers.get("x-cache"));
  check("a draft is noindex", draft.headers.get("x-robots-tag") === "noindex, nofollow");
  check("a draft is always revalidated", draft.headers.get("cache-control") === "max-age=0, no-cache, must-revalidate");
  check("a draft link stores its cookie", (draft.headers.get("set-cookie") ?? "").startsWith("__deco_draft="));
  check("a preview never sends the visitor's cookie", visitorCookies(draft).length === 0, draft.headers.getSetCookie().join(" | "));
  // An old release is named by its revision id (`<inv>-<uuidv7>`, isRevisionId), not a git SHA.
  const OLD_RELEASE = "fe6a4b87d3ff-019a52c0-1e2f-7a3b-8c4d-5e6f7a8b9c0d";
  const oldRelease = await get(`/summer-shirt/p?__draft=${OLD_RELEASE}`);
  await oldRelease.text();
  check(
    // This app has no hosted releases, so the revision can't be read: the render fails, and a
    // failed render never stores the link's cookie.
    "an old release's revision id from a Studio link is a preview: always revalidated, its cookie only with a render below 500, no visitor cookie",
    oldRelease.headers.get("cache-control") === "max-age=0, no-cache, must-revalidate" &&
      (oldRelease.headers.get("set-cookie") ?? "").startsWith(`__deco_draft=${OLD_RELEASE};`) ===
        oldRelease.status < 500 &&
      visitorCookies(oldRelease).length === 0,
    `${oldRelease.status} ${oldRelease.headers.get("cache-control")} ${oldRelease.headers.getSetCookie().join(" | ")}`,
  );
  check("the draft page publishes the draft for the badge", draftBody.includes("window.__DECO_DRAFT="));
  const off = await get("/summer-shirt/p?__draft=off");
  await off.text();
  check(
    "?__draft=off is a preview too: always revalidated, never from the page cache, the cookie expired",
    off.headers.get("cache-control") === "max-age=0, no-cache, must-revalidate" &&
      !off.headers.has("x-cache") &&
      (off.headers.get("set-cookie") ?? "").includes("Max-Age=0"),
    `${off.headers.get("cache-control")} ${off.headers.get("x-cache")} ${off.headers.get("set-cookie")}`,
  );
  const gone = await get(`/summer-shirt/p?__draft=${encodeURIComponent(GONE_POINTER)}`);
  const goneBody = await gone.text();
  check(
    "a link to a deleted draft renders the published page with the notice, never a 500",
    gone.status === 200 &&
      goneBody.includes("Summer shirt") &&
      goneBody.includes("window.__DECO_DRAFT_UNAVAILABLE=true") &&
      (gone.headers.get("set-cookie") ?? "").includes("Max-Age=0"),
    `${gone.status} ${gone.headers.get("set-cookie")}`,
  );

  const purge = await get("/_cache/purge", { method: "POST", body: JSON.stringify({ paths: ["/summer-shirt/p"] }) });
  check("the purge route answers 401 without the PURGE_TOKEN secret", purge.status === 401, purge.status);
} catch (error) {
  console.error(error);
  failures.push("crashed");
} finally {
  try {
    process.kill(-server.pid, "SIGTERM");
  } catch {}
  draftServer.close();
}

if (failures.length) {
  console.error(`\n${failures.length} failed`);
  process.exit(1);
}
console.log("\nall passed");
