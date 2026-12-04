// @vitest-environment node
/**
 * blocks#866: setupApps() runs again on every isolate's first request
 * (reconfigureAppsOnce). That re-init must remove only what setupApps itself
 * registered — never invoke handlers or commerce-loader overrides a site
 * registered after autoconfigApps().
 */

import {
  clearCommerceLoaders,
  getRegisteredCommerceLoader,
  registerCommerceLoaders,
} from "@decocms/blocks/cms";
import { afterEach, describe, expect, it } from "vitest";
import { clearInvokeHandlers, handleInvoke, registerInvokeHandlers } from "../admin/invoke";
import { type AppDefinition, setupApps } from "./setupApps";

const appLoader = async () => ({ from: "app" });

function shopifyApp(): AppDefinition {
  return {
    name: "shopify",
    state: {},
    manifest: {
      name: "shopify",
      loaders: { "shopify/loaders/ProductListingPage": { default: appLoader } },
      actions: {},
    },
  };
}

async function invoke(key: string) {
  const res = await handleInvoke(
    new Request(`http://localhost/deco/invoke/${key}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    }),
  );
  return { status: res.status, body: await res.json() };
}

afterEach(() => {
  clearInvokeHandlers();
  clearCommerceLoaders();
});

describe("setupApps re-init keeps site registrations (blocks#866)", () => {
  it("keeps a site invoke handler registered after setupApps", async () => {
    await setupApps([shopifyApp()]);
    registerInvokeHandlers({
      "site/actions/newsletter/subscribe": async () => ({ ok: true }),
    });

    await setupApps([shopifyApp()]); // reconfigureAppsOnce

    const res = await invoke("site/actions/newsletter/subscribe");
    expect(res.body).toEqual({ ok: true });
  });

  it("still removes app handlers when the app goes away", async () => {
    await setupApps([shopifyApp()]);
    await setupApps([]);

    const res = await invoke("shopify/loaders/ProductListingPage");
    expect(res.body).toHaveProperty("error");
  });

  it("keeps a site override of an app commerce loader across re-inits", async () => {
    await setupApps([shopifyApp()]);
    const siteWrapper = async () => ({ from: "site" });
    registerCommerceLoaders({ "shopify/loaders/ProductListingPage": siteWrapper });

    await setupApps([shopifyApp()]);
    expect(getRegisteredCommerceLoader("shopify/loaders/ProductListingPage")).toBe(siteWrapper);

    await setupApps([shopifyApp()]);
    expect(getRegisteredCommerceLoader("shopify/loaders/ProductListingPage")).toBe(siteWrapper);
  });

  it("re-registers the app commerce loader when nothing overrode it", async () => {
    await setupApps([shopifyApp()]);
    const first = getRegisteredCommerceLoader("shopify/loaders/ProductListingPage");
    expect(first).toBeDefined();

    await setupApps([shopifyApp()]);
    const second = getRegisteredCommerceLoader("shopify/loaders/ProductListingPage");
    expect(second).toBeDefined();
    expect(await second!({})).toEqual({ from: "app" });
  });

  it("keeps the `.ts` alias of a site override too", async () => {
    await setupApps([shopifyApp()]);
    const siteWrapper = async () => ({ from: "site" });
    registerCommerceLoaders({
      "shopify/loaders/ProductListingPage": siteWrapper,
      "shopify/loaders/ProductListingPage.ts": siteWrapper,
    });

    await setupApps([shopifyApp()]);
    expect(getRegisteredCommerceLoader("shopify/loaders/ProductListingPage.ts")).toBe(siteWrapper);
  });
});
