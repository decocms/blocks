/**
 * PII loaders/actions that run with the store appKey/appToken must stay off the
 * unauthenticated /deco/invoke surface. `serverOnly` matches manifest keys by
 * string (exact module key, or `module/fn` for a single export), so a rename on
 * either side would silently drop the protection — pin both sides here.
 *
 * Entries are either a MODULE key (`vtex/loaders/orders`, covers every export)
 * or a FUNCTION key (`vtex/loaders/profile/getProfileByEmail`, covers just that
 * export so sibling client-safe exports like `passwordLastUpdate` stay public).
 */

import { describe, expect, it } from "vitest";
import manifest from "../manifest.gen";
import { configure } from "../mod";

describe("vtex app serverOnly", () => {
	it("marks the privileged / PII handlers as server-only", async () => {
		const app = await configure({ account: "store" }, async () => null);
		expect(app?.serverOnly).toEqual(
			expect.arrayContaining([
				"vtex/actions/masterData",
				"vtex/loaders/profile/getProfileByEmail",
				"vtex/loaders/profile/getCurrentProfile",
				"vtex/loaders/orders",
			]),
		);
	});

	it("every serverOnly entry resolves to a real manifest module or export", async () => {
		const app = await configure({ account: "store" }, async () => null);
		const modules: Record<string, Record<string, unknown>> = {
			...(manifest.loaders ?? {}),
			...(manifest.actions ?? {}),
		};
		for (const entry of app?.serverOnly ?? []) {
			if (modules[entry]) continue; // module-level key — covers every export
			// function-level key: "<moduleKey>/<fnName>"
			const idx = entry.lastIndexOf("/");
			const moduleKey = entry.slice(0, idx);
			const fnName = entry.slice(idx + 1);
			expect(modules[moduleKey], `module ${moduleKey} (from ${entry})`).toBeTruthy();
			expect(Object.keys(modules[moduleKey]), `export ${fnName} in ${moduleKey}`).toContain(
				fnName,
			);
		}
	});

	it("keeps client-safe profile/address exports public (not server-only)", async () => {
		const app = await configure({ account: "store" }, async () => null);
		const isServerOnly = (key: string) =>
			(app?.serverOnly ?? []).some((e) => key === e || key.startsWith(`${e}/`));
		// Public CEP lookup and the site-registered password helper must NOT be gated.
		expect(isServerOnly("vtex/loaders/address/getAddressByPostalCode")).toBe(false);
		expect(isServerOnly("vtex/loaders/profile/passwordLastUpdate")).toBe(false);
	});

	it("masterData module still exposes the privileged CRUD exports it guards", async () => {
		expect(Object.keys(manifest.actions["vtex/actions/masterData"])).toEqual(
			expect.arrayContaining([
				"searchDocumentsFull",
				"getDocument",
				"createDocument",
				"patchDocument",
			]),
		);
	});
});
