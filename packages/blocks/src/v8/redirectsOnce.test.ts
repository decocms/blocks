/**
 * `client.redirects()` reads plain saved rules once per body: every request on
 * the same body gets the same frozen array, so `matchRoute` builds its trie
 * once per body instead of on every request.
 */
import { describe, expect, it } from "vitest";
import { createCMS } from "./cms";
import { matchRoute } from "./matchRoute";

const rules = [
  { from: "/a", to: "/b", permanent: true },
  { redirect: { from: "/old", to: "/new", type: "temporary" } },
];

function cmsWith(redirectsBody: unknown, blocks = {}) {
  return createCMS({ blocks, content: { revision: "r1", blocks: { Redirects: redirectsBody } } });
}

describe("redirects() on plain rules", () => {
  it("returns the same frozen array to every request", async () => {
    const cms = cmsWith({ __resolveType: "redirects", redirects: rules });
    const [first] = await cms.forRelease().redirects();
    const [second] = await cms.forRelease().redirects();
    expect(first).toBe(second);
    expect(first).toEqual(rules);
    expect(Object.isFrozen(first)).toBe(true);
    expect(Object.isFrozen(first?.[0])).toBe(true);
    expect(matchRoute("/a", { routes: [], redirects: first ?? [] })).toMatchObject({
      kind: "redirect",
      location: "/b",
      status: 301,
    });
    expect(matchRoute("/old", { routes: [], redirects: second ?? [] })).toMatchObject({
      kind: "redirect",
      status: 307,
    });
  });

  it("leaves out rules that aren't objects, as the built-in does", async () => {
    const cms = cmsWith({ __resolveType: "redirects", redirects: [1, null, rules[0]] });
    const [list] = await cms.forRelease().redirects();
    expect(list).toEqual([rules[0]]);
  });

  it("resolves through the site's own redirects block when it replaces the built-in", async () => {
    const cms = cmsWith(
      { __resolveType: "redirects", redirects: rules },
      { redirects: () => [{ from: "/site", to: "/own" }] },
    );
    const [list] = await cms.forRelease().redirects();
    expect(list).toEqual([{ from: "/site", to: "/own" }]);
  });

  it("resolves rules that hold blocks on every request", async () => {
    const cms = cmsWith({
      __resolveType: "redirects",
      redirects: [{ __resolveType: "redirect", from: "/x", to: "/y" }],
    });
    const [first] = await cms.forRelease().redirects();
    const [second] = await cms.forRelease().redirects();
    expect(first).toEqual([{ from: "/x", to: "/y" }]);
    expect(first).not.toBe(second);
  });
});
