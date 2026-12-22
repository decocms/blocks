// @vitest-environment node
import Ajv from "ajv";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  createFixture,
  type Fixture,
  FOLDER_REVISION,
  folderAsProduction,
  recorder,
  STORE_FILES,
} from "../__tests__/fixture";
import { BUILT_IN_BLOCKS, BUILT_IN_USES } from "../builtins";
import { readSavedBlocks, type SavedBlocks } from "../content";
import { decoPaths } from "../root";
import { runCli } from "../run";
import { type DecoMeta, generateSchema } from "../schema/generate";
import { writeSchema } from "../schema/index";
import { check, checkContent, formatProblems, type Problem } from "./index";

/** deco check reads production from the CDN; here, the fixture's own blocks. */
const production = (fixture: Fixture) => folderAsProduction(() => fixture.root);
const CHECKING = `checking production (revision ${FOLDER_REVISION})`;

let store: Fixture;
let meta: DecoMeta;

beforeAll(async () => {
  store = createFixture(STORE_FILES);
  ({ meta } = await generateSchema(decoPaths(store.root)));
}, 60_000);
afterAll(() => store?.remove());

function saved(blocks: Record<string, Record<string, unknown>>): SavedBlocks {
  return {
    blocks,
    files: Object.fromEntries(
      Object.keys(blocks).map((name) => [name, `${encodeURIComponent(name)}.json`]),
    ),
    diagnostics: [],
  };
}

const run = (blocks: Record<string, Record<string, unknown>>) => checkContent(meta, saved(blocks));
const lines = (problems: Problem[]) =>
  problems.map(
    (p) =>
      `${p.file.replace(".deco/blocks/", "")} ${p.severity === "warning" ? "warning " : ""}${p.path ? `${p.path}: ` : ""}${p.message}`,
  );

const hero = { __resolveType: "hero", title: "Summer", size: "md" };
/** A CMS block with nothing in it. */
const SETTINGS = { __resolveType: "cms-settings" };
const page = (sections: unknown[], extra: Record<string, unknown> = {}) => ({
  __resolveType: "page",
  name: "Home",
  path: "/",
  sections,
  ...extra,
});

/** deco check's message for a saved block typed as another saved block. */
const chainMessage = (chain: string[], inherited: string) =>
  `saved block "${chain[0]}" is typed as another saved block (${chain.join(" → ")}): ` +
  `it renders, but Studio's editor follows one hop, finds no form for "${chain[1]}" and shows an empty one. ` +
  `Set its __resolveType to "${chain[chain.length - 1]}"` +
  (inherited ? ` and copy in the props it inherits from "${chain[1]}" (${inherited})` : "");
/** deco check's message for a reference that carries props of its own. */
const overridesMessage = (name: string, props: string[], type: string, inherited = "") =>
  `reference to saved block "${name}" carries its own props (${props.join(", ")}): ` +
  `they apply when the page renders, but Studio's editor shows and edits "${name}" itself, ` +
  `ignores them and saves edits to "${name}" for every use. ` +
  `Make it a bare reference ({ "__resolveType": "${name}" }), or inline it: set its __resolveType to "${type}"` +
  (inherited ? ` and copy in the props of "${name}" it doesn't set (${inherited})` : "");
/** deco check's message for a reference to a saved block whose name Studio reads as a module path. */
const unopenableMessage = (name: string, ending: string) =>
  `reference to saved block "${name}" can't be edited in Studio: its name ends in "${ending}", ` +
  `so Studio's editor reads it as a module path, finds no form for it and shows an empty one. ` +
  `Rename the saved block (no "." followed by letters or digits at the end) and update its references`;

describe("props match the block type's schema", () => {
  it("passes content that fits", () => {
    expect(run({ HomePage: page([hero]) })).toEqual([]);
  });

  it("reports required fields, enums and limits with plain wording", () => {
    const problems = run({
      HomePage: page([
        { __resolveType: "hero", size: "xl", count: 11 },
        { __resolveType: "hero", title: "x".repeat(214), size: "sm" },
      ]),
    });
    expect(lines(problems)).toEqual([
      "HomePage.json sections[0].title: required",
      'HomePage.json sections[0].size: "xl" isn\'t one of "sm", "md", "lg"',
      "HomePage.json sections[0].count: 11, max 10",
      "HomePage.json sections[1].title: 214 characters, max 60",
    ]);
  });

  it("reports fields the code doesn't declare (a renamed prop)", () => {
    expect(lines(run({ HomePage: page([{ ...hero, headline: "old name" }]) }))).toEqual([
      "HomePage.json sections[0].headline: unknown field",
    ]);
  });

  it("reports type mismatches", () => {
    expect(lines(run({ Card: { __resolveType: "catalog-product", slug: 42 } }))).toEqual([
      "Card.json slug: expected a string, got a number",
    ]);
  });

  it("accepts null for an optional field and a plain value for a field blocks can fill", () => {
    expect(
      run({
        Card: { __resolveType: "product-card", title: "t", product: { name: "Shirt", price: 10 } },
        Hero: { ...hero, image: null },
      }),
    ).toEqual([]);
  });

  it("explains a plain value that doesn't fit the field's plain form", () => {
    expect(
      lines(
        run({ Card: { __resolveType: "product-card", title: "t", product: { name: "Shirt" } } }),
      ),
    ).toEqual(["Card.json product.price: required"]);
  });
});

describe("a required text that is there but empty", () => {
  let menu: Fixture;
  let own: DecoMeta;
  beforeAll(async () => {
    menu = createFixture({
      "src/menu.tsx": `
export interface Banner { image: string; alt?: string; wide?: boolean; size?: { width: number; unit: string } }
export interface Entry { label: string; banner?: Banner }
export interface Text { kind: "text"; text: string }
export interface Picture { kind: "picture"; src: string }
export interface Props {
  title: string;
  entries: Entry[];
  main?: Entry;
  cover?: { banner: Banner };
  /** @minLength 1 */
  code?: string;
  /** @minLength 1 */
  sku: string;
  align: "" | "left";
  tags: string[];
  labels: Record<string, string>;
  media?: Text | Picture;
  /** @hide */
  tracking?: string;
}
export default function Menu(props: Props) { return <div>{props.title}</div>; }`,
      ".deco/index.ts": `import Menu from "../src/menu"; export default { menu: Menu };`,
    });
    ({ meta: own } = await generateSchema(decoPaths(menu.root)));
  }, 60_000);
  afterAll(() => menu?.remove());

  const base = {
    __resolveType: "menu",
    title: "Menu",
    entries: [],
    sku: "1",
    align: "left",
    tags: [],
    labels: {},
  };
  const found = (props: Record<string, unknown>) =>
    lines(checkContent(own, saved({ Menu: { ...base, ...props } })));

  it("warns at its path, in the block, a list item and a nested object", () => {
    expect(
      found({
        title: "",
        entries: [{ label: "Shoes" }, { label: "" }],
        main: { label: "", banner: { image: "", alt: "Sale" } },
      }),
    ).toEqual([
      "Menu.json warning title: required, but empty",
      "Menu.json warning entries[1].label: required, but empty",
      "Menu.json warning main.label: required, but empty",
      "Menu.json warning main.banner.image: required, but empty",
    ]);
  });

  it("says nothing inside an optional object nobody filled in", () => {
    for (const banner of [
      { image: "" },
      { image: "", alt: " " },
      { image: "", size: { width: null, unit: "" } },
    ]) {
      expect(
        found({ main: { label: "Shoes", banner } }).filter((l) => l.includes("empty")),
      ).toEqual([]);
    }
    // The object around it is optional and blank too.
    expect(found({ cover: { banner: { image: "" } } })).toEqual([]);
  });

  it("asks again once one of its fields has a value: false and 0 are values", () => {
    for (const rest of [{ alt: "Sale" }, { wide: false }, { size: { width: 0, unit: "px" } }]) {
      expect(found({ main: { label: "Shoes", banner: { image: "", ...rest } } })).toEqual([
        "Menu.json warning main.banner.image: required, but empty",
      ]);
    }
  });

  it("says nothing about an empty list or map, a space, an allowed empty option or an optional text", () => {
    expect(
      found({
        title: " ",
        align: "",
        tracking: "",
        main: { label: "Shoes", banner: { image: "/a.png", alt: "" } },
      }),
    ).toEqual([]);
  });

  it("says nothing in a union of objects: which one the value is, is unknown", () => {
    expect(found({ media: { kind: "text", text: "" } })).toEqual([]);
  });

  it("a missing field stays an error, and an error at the same path isn't repeated as a warning", () => {
    expect(found({ sku: "", main: { banner: { image: "/a.png" } } })).toEqual([
      "Menu.json main.label: required",
      "Menu.json sku: 0 characters, min 1",
    ]);
  });

  it("exits 0 when it is all there is to say", async () => {
    await writeSchema(decoPaths(menu.root));
    menu.write(".deco/blocks/Menu.json", JSON.stringify({ ...base, title: "" }));
    const out = recorder();
    expect(check({ root: menu.root, reporter: out })).toBe(0);
    expect(out.text()).toContain("warning: title: required, but empty");
    expect(out.text()).toContain("1 saved block checked: 0 errors, 1 warning");
  });
});

describe("__resolveType", () => {
  it("reports a name that is no block type and no saved block once, at the top or nested", () => {
    expect(
      lines(
        run({
          Promo: { __resolveType: "promo-banner" },
          HomePage: page([{ __resolveType: "nope" }]),
        }),
      ),
    ).toEqual([
      'HomePage.json sections[0]: no saved block or block type "nope"',
      'Promo.json no saved block or block type "promo-banner"',
    ]);
  });

  it("accepts built-ins, aliases and saved blocks", () => {
    expect(
      run({
        Legacy: {
          __resolveType: "website/pages/Page.tsx",
          name: "Old",
          path: "/old",
          sections: [],
        },
        Summer: hero,
        HomePage: page([{ __resolveType: "Summer" }]),
      }),
    ).toEqual([]);
  });

  it("reports a missing __resolveType on a saved block", () => {
    expect(lines(run({ Bare: { title: "x" } }))).toEqual([
      "Bare.json missing __resolveType: a saved block names the function it calls",
    ]);
  });

  it("reports a reference cycle", () => {
    expect(
      lines(
        run({
          A: { __resolveType: "B" },
          B: { __resolveType: "A" },
          P: page([{ __resolveType: "A" }]),
        }),
      ),
    ).toContain("P.json sections[0]: references form a cycle: A → B → A");
  });
});

describe("typed references", () => {
  it("accepts a block whose function returns the field's type", () => {
    expect(
      run({
        Card: {
          __resolveType: "product-card",
          title: "t",
          product: { __resolveType: "catalog-product", slug: "shirt" },
          related: { __resolveType: "product-list", count: 3 },
        },
      }),
    ).toEqual([]);
  });

  it("rejects a block that returns something else", () => {
    expect(
      lines(
        run({
          Card: {
            __resolveType: "product-card",
            title: "t",
            product: { __resolveType: "product-list", count: 3 },
          },
        }),
      ),
    ).toEqual([
      "Card.json product: \"product-list\" doesn't fit here: its function doesn't return this field's type",
    ]);
  });

  it("rejects a block in a plain field, and a non-JSX block in sections", () => {
    expect(
      lines(
        run({
          Footer: {
            __resolveType: "footer",
            menu: { items: [] },
            enabled: { __resolveType: "weekday", days: [] },
            label: "x",
          },
          HomePage: page([{ __resolveType: "weekday", days: ["Sat"] }]),
        }),
      ),
    ).toEqual([
      'Footer.json enabled: "weekday" doesn\'t fit here: this field takes a plain value',
      "HomePage.json sections[0]: \"weekday\" doesn't fit here: its function doesn't return this field's type",
    ]);
  });

  it("checks a saved block reference by the type it resolves to", () => {
    expect(
      lines(
        run({
          MyProduct: { __resolveType: "catalog-product", slug: "s" },
          MyList: { __resolveType: "product-list", count: 1 },
          Good: {
            __resolveType: "product-card",
            title: "t",
            product: { __resolveType: "MyProduct" },
          },
          Bad: { __resolveType: "product-card", title: "t", product: { __resolveType: "MyList" } },
        }),
      ),
    ).toEqual([
      'Bad.json product: saved block "MyList" (a "product-list") doesn\'t fit here: its function doesn\'t return this field\'s type',
    ]);
  });

  it("checks a reference's overrides against the saved block's type", () => {
    expect(
      lines(run({ Summer: hero, HomePage: page([{ __resolveType: "Summer", size: "huge" }]) })),
    ).toEqual([
      `HomePage.json sections[0]: ${overridesMessage("Summer", ["size"], "hero", "title")}`,
      'HomePage.json sections[0].size: "huge" isn\'t one of "sm", "md", "lg"',
    ]);
  });
});

describe("saved blocks Studio's editor can open", () => {
  // Flagged: a saved block typed as another saved block, with or without props.
  it("rejects a saved block typed as another saved block that overrides its props", () => {
    expect(lines(run({ Summer: hero, Island: { __resolveType: "Summer", size: "lg" } }))).toEqual([
      `Island.json ${chainMessage(["Island", "Summer", "hero"], "title")}`,
    ]);
  });

  it("rejects a bare alias block", () => {
    expect(lines(run({ Summer: hero, Alias: { __resolveType: "Summer" } }))).toEqual([
      `Alias.json ${chainMessage(["Alias", "Summer", "hero"], "title, size")}`,
    ]);
  });

  it("names every hop of a longer chain and checks the merged props against the last type", () => {
    expect(
      lines(
        run({
          Summer: hero,
          A: { __resolveType: "Summer" },
          B: { __resolveType: "A", size: "huge" },
        }),
      ),
    ).toEqual([
      `A.json ${chainMessage(["A", "Summer", "hero"], "title, size")}`,
      `B.json ${chainMessage(["B", "A", "Summer", "hero"], "title")}`,
      'B.json size: "huge" isn\'t one of "sm", "md", "lg"',
    ]);
  });

  it("follows a chain of any length (past the 8 hops Studio's block list follows)", () => {
    const blocks: Record<string, Record<string, unknown>> = { H0: hero };
    for (let i = 1; i <= 10; i++) blocks[`H${i}`] = { __resolveType: `H${i - 1}` };
    const found = lines(run(blocks));
    expect(found).toHaveLength(10);
    expect(found).toContain(
      `H10.json ${chainMessage(["H10", "H9", "H8", "H7", "H6", "H5", "H4", "H3", "H2", "H1", "H0", "hero"], "title, size")}`,
    );
  });

  it("reports a cycle once, as a cycle", () => {
    expect(lines(run({ A: { __resolveType: "B" }, B: { __resolveType: "A" } }))).toEqual([
      "A.json references form a cycle: B → A → B",
      "B.json references form a cycle: A → B → A",
    ]);
  });

  it("reports a chain that ends at no block type as that name only", () => {
    expect(lines(run({ A: { __resolveType: "Gone" }, B: { __resolveType: "A" } }))).toEqual([
      'A.json no saved block or block type "Gone"',
    ]);
  });

  // Flagged: a reference with props of its own, wherever it sits.
  it("rejects a page section that references a saved block with props of its own", () => {
    expect(
      lines(run({ Summer: hero, HomePage: page([{ __resolveType: "Summer", size: "lg" }]) })),
    ).toEqual([
      `HomePage.json sections[0]: ${overridesMessage("Summer", ["size"], "hero", "title")}`,
    ]);
  });

  it("rejects a nested prop that references a saved block with props of its own", () => {
    expect(
      lines(
        run({
          MyProduct: { __resolveType: "catalog-product", slug: "s" },
          Card: {
            __resolveType: "product-card",
            title: "t",
            product: { __resolveType: "MyProduct", slug: "other" },
          },
        }),
      ),
    ).toEqual([`Card.json product: ${overridesMessage("MyProduct", ["slug"], "catalog-product")}`]);
  });

  it("rejects one in a lazy block and in a variant's value", () => {
    expect(
      lines(
        run({
          Summer: hero,
          MyProduct: { __resolveType: "catalog-product", slug: "s" },
          Hero: {
            ...hero,
            later: { __resolveType: "lazy", value: { __resolveType: "MyProduct", slug: "x" } },
          },
          HomePage: page([
            {
              __resolveType: "multivariate",
              variants: [
                {
                  rule: { __resolveType: "always" },
                  value: { __resolveType: "lazy", value: { __resolveType: "Summer", size: "sm" } },
                },
              ],
            },
          ]),
        }),
      ),
    ).toEqual([
      `Hero.json later.value: ${overridesMessage("MyProduct", ["slug"], "catalog-product")}`,
      `HomePage.json sections[0].variants[0].value.value: ${overridesMessage("Summer", ["size"], "hero", "title")}`,
    ]);
  });

  it("rejects a reference whose overrides are empty objects (they replace the saved values)", () => {
    expect(
      lines(
        run({
          MyProduct: { __resolveType: "catalog-product", slug: "s" },
          Card: {
            __resolveType: "product-card",
            title: "t",
            product: { __resolveType: "MyProduct", extra: {} },
          },
        }),
      ).filter((line) => line.includes("carries its own props")),
    ).toEqual([
      `Card.json product: ${overridesMessage("MyProduct", ["extra"], "catalog-product", "slug")}`,
    ]);
  });

  // Flagged: a reference to a saved block whose name Studio reads as a module path.
  it("rejects a reference to a saved block whose name ends in a dot and letters or digits", () => {
    expect(
      lines(
        run({
          "Promo 2.0": hero,
          "Product.v2": { __resolveType: "catalog-product", slug: "s" },
          HomePage: page([{ __resolveType: "Promo 2.0" }]),
          Card: {
            __resolveType: "product-card",
            title: "t",
            product: { __resolveType: "Product.v2" },
          },
        }),
      ),
    ).toEqual([
      `Card.json product: ${unopenableMessage("Product.v2", ".v2")}`,
      `HomePage.json sections[0]: ${unopenableMessage("Promo 2.0", ".0")}`,
    ]);
  });

  it("rejects a reference to a saved block named constructor", () => {
    expect(
      lines(run({ constructor: hero, HomePage: page([{ __resolveType: "constructor" }]) })),
    ).toEqual([
      'HomePage.json sections[0]: reference to saved block "constructor" can\'t be edited in Studio: ' +
        "Studio's editor never reads \"constructor\" as a saved block's name, finds no form for it and " +
        "shows an empty one. Rename the saved block and update its references",
    ]);
  });

  it("accepts a dotted name that is never referenced, and a dot inside a name", () => {
    expect(
      run({
        "Promo 2.0": hero,
        "Promo 2.0 home": hero,
        HomePage: page([{ __resolveType: "Promo 2.0 home" }]),
      }),
    ).toEqual([]);
  });

  // Allowed: what Studio's editor opens and edits.
  it("accepts bare references to a typed saved block anywhere", () => {
    expect(
      run({
        Summer: hero,
        MyProduct: { __resolveType: "catalog-product", slug: "s" },
        Card: {
          __resolveType: "product-card",
          title: "t",
          product: { __resolveType: "MyProduct" },
        },
        Hero: {
          ...hero,
          later: { __resolveType: "lazy", value: { __resolveType: "MyProduct" } },
        },
        HomePage: page([
          { __resolveType: "Summer" },
          {
            __resolveType: "multivariate",
            variants: [
              {
                rule: { __resolveType: "always" },
                value: { __resolveType: "lazy", value: { __resolveType: "Summer" } },
              },
            ],
          },
        ]),
      }),
    ).toEqual([]);
  });

  it("accepts saved blocks typed by a block type, an alias or a structural built-in", () => {
    expect(
      run({
        Summer: hero,
        Legacy: {
          __resolveType: "website/pages/Page.tsx",
          name: "Old",
          path: "/old",
          sections: [{ __resolveType: "Summer" }],
        },
        MyProduct: { __resolveType: "catalog-product", slug: "s" },
        LazyProduct: { __resolveType: "lazy", value: { __resolveType: "MyProduct" } },
        Hero: { ...hero, later: { __resolveType: "LazyProduct" } },
      }),
    ).toEqual([]);
  });

  it("fails deco check (exit 1) on a chained saved block", async () => {
    const fixture = createFixture({
      ".deco/schema.gen.json": meta,
      ".deco/blocks/CMS.json": SETTINGS,
      ".deco/blocks/Summer.json": hero,
      ".deco/blocks/Island.json": { __resolveType: "Summer", size: "lg" },
    });
    try {
      let json = "";
      const code = await runCli(["check", "--json"], {
        cwd: fixture.root,
        reporter: recorder(),
        stdout: (text) => {
          json += text;
        },
        ...production(fixture),
      });
      expect(code).toBe(1);
      const out = JSON.parse(json);
      expect(out.errors).toBe(1);
      expect(out.problems).toEqual([
        {
          file: ".deco/blocks/Island.json",
          path: "",
          message: chainMessage(["Island", "Summer", "hero"], "title"),
          severity: "error",
        },
      ]);
    } finally {
      fixture.remove();
    }
  });
});

describe("lazy blocks", () => {
  it("accepts a lazy block in a Lazy<T> field and checks its value as a T", () => {
    expect(
      run({
        Hero: {
          ...hero,
          later: { __resolveType: "lazy", value: { __resolveType: "catalog-product", slug: "x" } },
        },
      }),
    ).toEqual([]);
    expect(
      lines(run({ Hero: { ...hero, later: { __resolveType: "lazy", value: { name: "x" } } } })),
    ).toEqual(["Hero.json later.value.price: required"]);
  });

  it("rejects anything else in a Lazy<T> field", () => {
    expect(lines(run({ Hero: { ...hero, later: { name: "x", price: 1 } } }))).toEqual([
      "Hero.json later: this field is Lazy<T>: wrap the value in a lazy block",
    ]);
    expect(
      lines(run({ Hero: { ...hero, later: { __resolveType: "catalog-product", slug: "x" } } })),
    ).toEqual(["Hero.json later: this field is Lazy<T>: wrap the value in a lazy block"]);
  });

  it("rejects a lazy block outside a Lazy<T> field", () => {
    expect(
      lines(
        run({
          Card: {
            __resolveType: "product-card",
            title: "t",
            product: { __resolveType: "lazy", value: {} },
          },
        }),
      ),
    ).toEqual(["Card.json product: a lazy block only fits a Lazy<T> field"]);
  });
});

describe("variants", () => {
  const variant = (rule: unknown, value: unknown) => ({ rule, value });
  const lazy = (value: unknown) => ({ __resolveType: "lazy", value });

  it("checks each variant's value against the field it varies", () => {
    const title = {
      __resolveType: "multivariate",
      variants: [
        variant({ __resolveType: "weekday", days: ["Sat"] }, lazy("Weekend")),
        variant({ __resolveType: "always" }, lazy(42)),
      ],
    };
    expect(lines(run({ Hero: { ...hero, title } }))).toEqual([
      "Hero.json title.variants[1].value.value: expected a string, got a number",
    ]);
  });

  it("requires the lazy wrapper under multivariate, but not under a legacy name", () => {
    expect(
      lines(
        run({
          Hero: {
            ...hero,
            title: {
              __resolveType: "multivariate",
              variants: [variant({ __resolveType: "always" }, "plain")],
            },
          },
        }),
      ),
    ).toEqual(["Hero.json title.variants[0].value: a variant's value must be a lazy block"]);
    expect(
      run({
        Hero: {
          ...hero,
          title: {
            __resolveType: "website/flags/multivariate.ts",
            variants: [variant({ __resolveType: "website/matchers/always.ts" }, "plain")],
          },
        },
      }),
    ).toEqual([]);
  });

  it("varies a whole sections list", () => {
    const sections = {
      __resolveType: "multivariate",
      variants: [variant({ __resolveType: "always" }, lazy([hero]))],
    };
    expect(run({ HomePage: page([], { sections }) })).toEqual([]);
  });

  it("requires a matcher as each rule", () => {
    expect(
      lines(
        run({
          Hero: {
            ...hero,
            title: {
              __resolveType: "multivariate",
              variants: [
                variant({ __resolveType: "catalog-product", slug: "x" }, lazy("a")),
                variant(true, lazy("b")),
              ],
            },
          },
        }),
      ),
    ).toEqual([
      "Hero.json title.variants[0].rule: \"catalog-product\" doesn't fit here: its function doesn't return this field's type",
      "Hero.json title.variants[1].rule: a rule must be a block whose function returns a boolean",
    ]);
  });

  it("warns, without failing, about a variant after an always rule", () => {
    const title = {
      __resolveType: "multivariate",
      variants: [
        variant({ __resolveType: "always" }, lazy("a")),
        variant({ __resolveType: "never" }, lazy("b")),
      ],
    };
    const problems = run({ Hero: { ...hero, title } });
    expect(lines(problems)).toEqual([
      "Hero.json warning title.variants[1]: can never be picked: variants[0] has an always rule",
    ]);
    expect(problems.every((p) => p.severity === "warning")).toBe(true);
  });
});

describe("names", () => {
  it("rejects a saved block named like a block type, a built-in or an alias", () => {
    expect(
      lines(
        run({
          hero,
          page: page([], { path: "/a" }),
          "website/pages/Page.tsx": page([], { path: "/b" }),
        }),
      ),
    ).toEqual([
      'hero.json saved block "hero" has the name of a block type',
      'page.json saved block "page" has the name of a built-in block',
      'website%2Fpages%2FPage.tsx.json saved block "website/pages/Page.tsx" has the name of an alias',
    ]);
  });
});

describe("routes", () => {
  it("rejects two entries at the same path, and templates of the same shape", () => {
    const post = (path: string) => ({ __resolveType: "post", name: "p", path, body: "b" });
    expect(
      lines(
        run({
          A: page([], { path: "/summer" }),
          B: page([], { path: "/summer/" }),
          C: post("/:slug/p"),
          D: post("/:id/p"),
          E: post("/blog/:slug"),
          F: post("/blog/archive"),
        }),
      ),
    ).toEqual([
      'B.json path: "/summer/" matches the same URLs as "/summer" in "A"',
      'D.json path: "/:id/p" matches the same URLs as "/:slug/p" in "C"',
    ]);
  });

  it("checks redirects as their own group, both shapes", () => {
    expect(
      lines(
        run({
          A: { __resolveType: "redirect", from: "/old", to: "/new", permanent: true },
          B: {
            __resolveType: "website/loaders/redirect.ts",
            redirect: { from: "/old", to: "/x", type: "temporary" },
          },
          C: page([], { path: "/old" }),
        }),
      ),
    ).toEqual([
      'B.json from: "/old" is also the from of "A"',
      "A.json warning not routed; move it into the redirects block",
      'B.json warning v7 redirect block (type website/loaders/redirect.ts) isn\'t routed: v8 routes only a block typed "redirects". Fold its rules into the "Redirects" block (type "redirects"; v7\'s type permanent is permanent: true) and delete it',
    ]);
  });
});

describe("leftover secret blocks", () => {
  it("points a v7 or prerelease secret block to the deploy platform's secrets", () => {
    const moved =
      "secrets live in your deploy platform's secrets, not in content: read the value in your site's code and pass it as a param, then delete this block; see /next/built-in-blocks#secrets";
    expect(
      lines(
        run({
          A: { __resolveType: "website/loaders/secret.ts", encrypted: "x" },
          B: { __resolveType: "secret", ciphertext: "v1.AbX3" },
        }),
      ),
    ).toEqual([
      `A.json unknown block type "website/loaders/secret.ts": ${moved}`,
      `B.json unknown block type "secret": ${moved}`,
    ]);
  });
});

describe("lists of lazy values", () => {
  const vault = (extra: Record<string, unknown>) => ({ __resolveType: "vault", ...extra });

  it("requires a lazy block in each Lazy<T>[] item and checks its value as a T", () => {
    expect(
      lines(
        run({
          V: vault({
            slots: [
              { __resolveType: "lazy", value: { __resolveType: "catalog-product", slug: "x" } },
              { name: "plain", price: 1 },
              { __resolveType: "lazy", value: { name: "x" } },
            ],
          }),
        }),
      ),
    ).toEqual([
      "V.json slots[1]: this field is Lazy<T>: wrap the value in a lazy block",
      "V.json slots[2].value.price: required",
    ]);
  });
});

describe("names that are also Object.prototype keys", () => {
  it("reports a __resolveType of constructor or toString as a missing name", () => {
    expect(
      lines(
        run({
          A: { __resolveType: "constructor" },
          B: { ...hero, product: { __resolveType: "toString" } },
          C: page([{ __resolveType: "hasOwnProperty" }]),
        }),
      ),
    ).toEqual([
      'A.json no saved block or block type "constructor"',
      'B.json product: no saved block or block type "toString"',
      'C.json sections[0]: no saved block or block type "hasOwnProperty"',
    ]);
  });

  it("treats saved blocks named constructor and toString as plain names", () => {
    const blocks = {
      constructor: { ...hero },
      toString: { __resolveType: "catalog-product", slug: "x" },
      Card: { __resolveType: "product-card", title: "t", product: { __resolveType: "toString" } },
    };
    expect(run(blocks)).toEqual([]);
  });

  it("reports a __proto__.json file instead of dropping it", () => {
    const fixture = createFixture({
      ".deco/blocks/__proto__.json": hero,
      ".deco/blocks/constructor.json": hero,
    });
    try {
      const savedBlocks = readSavedBlocks(`${fixture.root}/.deco/blocks`);
      expect(Object.keys(savedBlocks.blocks)).toEqual(["constructor"]);
      expect(lines(checkContent(meta, savedBlocks))).toEqual([
        '__proto__.json not a valid entry name (the name "__proto__" is reserved); rename the file',
      ]);
    } finally {
      fixture.remove();
    }
  });
});

describe("formats and character counts", () => {
  it("checks date and date-time values, and leaves widget formats alone", () => {
    const campaigns = (a: string, b: string) => ({
      campaigns: {
        __resolveType: "calendar",
        a: { start: a, end: "2026-12-31T23:59:59Z" },
        b: { start: b, end: "2026-12-31T23:59:59Z" },
      },
    });
    expect(lines(run(campaigns("not a date", "2026-02-30T10:00")))).toEqual([
      'campaigns.json a.start: "not a date" isn\'t a valid date-time',
      'campaigns.json b.start: "2026-02-30T10:00" isn\'t a valid date-time',
    ]);
    expect(lines(run(campaigns("2026-11-27T09:00Z", "2026-11-27T09:00:00.000-03:00")))).toEqual([]);
    // image-uri is a widget, not a rule: any string goes.
    expect(run({ Hero: { ...hero, image: "/assets/a b.png" } })).toEqual([]);
  });

  it("counts characters as the validator does, so the numbers agree", () => {
    expect(lines(run({ Hero: { ...hero, title: "🎉".repeat(61) } }))).toEqual([
      "Hero.json title: 61 characters, max 60",
    ]);
    expect(run({ Hero: { ...hero, title: "🎉".repeat(60) } })).toEqual([]);
  });
});

describe("the generated schema and deco check agree", () => {
  /**
   * Plain Ajv over the generated schema, as any JSON Schema tool reads it.
   * `nullable` is the site editor's dialect (Ajv only allows it next to
   * `type`), so it's dropped; nothing here is null.
   */
  function validateAgainstSchema(definitionKey: string, block: unknown) {
    const ajv = new Ajv({ strict: false, allErrors: true, validateFormats: false });
    const schema = JSON.parse(
      JSON.stringify({ definitions: meta.schema.definitions, root: meta.schema.root }),
      (key, value) => (key === "nullable" ? undefined : value),
    );
    ajv.addSchema({ $id: "meta", ...schema });
    const validate = ajv.compile({ $ref: `meta#/definitions/${definitionKey}` });
    return validate(block) ? [] : (validate.errors ?? []);
  }
  const lazy = (value: unknown) => ({ __resolveType: "lazy", value });

  it("varies a page's sections with lazy values under multivariate", () => {
    const home = page([], {
      sections: {
        __resolveType: "multivariate",
        variants: [{ rule: { __resolveType: "always" }, value: lazy([hero]) }],
      },
    });
    expect(validateAgainstSchema(btoa("page"), home)).toEqual([]);
    expect(run({ HomePage: home })).toEqual([]);
  });

  it("varies them with plain values under the legacy names", () => {
    const home = page([], {
      sections: {
        __resolveType: "website/flags/multivariate.ts",
        variants: [{ rule: { __resolveType: "always" }, value: [hero] }],
      },
    });
    expect(validateAgainstSchema(btoa("page"), home)).toEqual([]);
    expect(run({ HomePage: home })).toEqual([]);
  });

  it("rejects plain values under multivariate, in both", () => {
    const home = page([], {
      sections: {
        __resolveType: "multivariate",
        variants: [{ rule: { __resolveType: "always" }, value: [hero] }],
      },
    });
    expect(validateAgainstSchema(btoa("page"), home)).not.toEqual([]);
    expect(lines(run({ HomePage: home }))).toEqual([
      "HomePage.json sections.variants[0].value: a variant's value must be a lazy block",
    ]);
  });

  it("does the same for a saved multivariate block on its own", () => {
    const own = {
      __resolveType: "multivariate",
      variants: [{ rule: { __resolveType: "always" }, value: lazy("anything") }],
    };
    expect(validateAgainstSchema(btoa("multivariate"), own)).toEqual([]);
    expect(run({ Flag: own })).toEqual([]);
    const plain = { ...own, variants: [{ rule: { __resolveType: "always" }, value: "x" }] };
    expect(validateAgainstSchema(btoa("multivariate"), plain)).not.toEqual([]);
    expect(lines(run({ Flag: plain }))).toEqual([
      "Flag.json variants[0].value: a variant's value must be a lazy block",
    ]);
  });
});

describe("deco check", () => {
  it("prints problems per file and exits 1, or 0 when only warnings remain", async () => {
    const fixture = createFixture(STORE_FILES);
    try {
      await writeSchema(decoPaths(fixture.root));
      fixture.write(".deco/blocks/CMS.json", SETTINGS);
      fixture.write(".deco/blocks/HomePage.json", page([{ __resolveType: "hero", size: "md" }]));
      fixture.write(".deco/blocks/Promo.json", { __resolveType: "promo-banner" });
      const out = recorder();
      expect(check({ cwd: fixture.root, reporter: out })).toBe(1);
      expect(out.text()).toBe(
        [
          ".deco/blocks/HomePage.json",
          "  sections[0].title: required",
          ".deco/blocks/Promo.json",
          '  no saved block or block type "promo-banner"',
          "3 saved blocks checked: 2 errors, 0 warnings",
        ].join("\n"),
      );

      fixture.write(".deco/blocks/HomePage.json", page([hero]));
      fixture.write(".deco/blocks/Promo.json", {
        ...hero,
        title: {
          __resolveType: "multivariate",
          variants: [
            { rule: { __resolveType: "always" }, value: { __resolveType: "lazy", value: "a" } },
            { rule: { __resolveType: "always" }, value: { __resolveType: "lazy", value: "b" } },
          ],
        },
      });
      const ok = recorder();
      expect(check({ cwd: fixture.root, reporter: ok })).toBe(0);
      expect(ok.lines.at(-1)?.message).toBe("3 saved blocks checked: 0 errors, 1 warning");
    } finally {
      fixture.remove();
    }
  }, 60_000);

  it("asks nothing about preview hosts (Studio keeps them); a CMS block still holding them gets a calm warning", () => {
    const fixture = createFixture({
      ".deco/schema.gen.json": meta,
      ".deco/blocks/Hero.json": { __resolveType: "hero", title: "Summer", size: "md" },
    });
    try {
      const out = recorder();
      expect(check({ cwd: fixture.root, reporter: out })).toBe(0);
      expect(out.text()).toBe("1 saved block checked: 0 errors, 0 warnings");
      for (const preview of [{ hosts: ["localhost:3000"] }, { hosts: [] }, "anything"]) {
        fixture.write(".deco/blocks/CMS.json", { __resolveType: "cms-settings", preview });
        const left = recorder();
        expect(check({ cwd: fixture.root, reporter: left })).toBe(0);
        expect(left.text()).toBe(
          ".deco/blocks/CMS.json\n  warning: preview: the site editor now keeps the addresses this site can be previewed on, " +
            "so this field isn't read any more: you can delete it\n2 saved blocks checked: 0 errors, 1 warning",
        );
      }
    } finally {
      fixture.remove();
    }
  });

  it("fails on unreadable files and without a schema", () => {
    const fixture = createFixture({ ".deco/blocks/Broken.json": "{" });
    try {
      expect(() => check({ cwd: fixture.root, reporter: recorder() })).toThrow(
        /run deco schema first/,
      );
      fixture.write(".deco/schema.gen.json", meta);
      const out = recorder();
      expect(check({ cwd: fixture.root, reporter: out })).toBe(1);
      expect(out.text()).toContain(".deco/blocks/Broken.json\n  invalid JSON");
    } finally {
      fixture.remove();
    }
  });

  it('requires "blocksMajor": 8 at the top of the schema, with a guided message', () => {
    expect(meta.blocksMajor).toBe(8);
    const fixture = createFixture({ ".deco/schema.gen.json": meta });
    try {
      const { blocksMajor: _, ...missing } = meta;
      for (const [schema, found] of [
        [missing, 'no top-level "blocksMajor"'],
        [{ ...meta, blocksMajor: 7 }, '"blocksMajor": 7'],
        [{ ...meta, blocksMajor: "8" }, '"blocksMajor": "8"'],
        [{ ...meta, blocksMajor: null }, '"blocksMajor": null'],
      ] as const) {
        fixture.write(".deco/schema.gen.json", schema);
        expect(() => check({ cwd: fixture.root, reporter: recorder() })).toThrow(
          new RegExp(`${found}; expected "blocksMajor": 8\\. .*run deco schema to regenerate it`),
        );
      }
      fixture.write(".deco/schema.gen.json", meta);
      expect(check({ cwd: fixture.root, reporter: recorder() })).toBe(0);
    } finally {
      fixture.remove();
    }
  });

  it("formats warnings with a prefix", () => {
    expect(
      formatProblems([
        { file: ".deco/blocks/A.json", path: "x", message: "m", severity: "warning" },
      ]),
    ).toBe(".deco/blocks/A.json\n  warning: x: m");
  });
});

describe("deco check --color", () => {
  const green = (t: string) => `\x1b[32m${t}\x1b[39m`;
  const red = (t: string) => `\x1b[31m${t}\x1b[39m`;
  const yellow = (t: string) => `\x1b[33m${t}\x1b[39m`;
  const dim = (t: string) => `\x1b[2m${t}\x1b[22m`;
  const bold = (t: string) => `\x1b[1m${t}\x1b[22m`;
  const hero = { __resolveType: "hero", title: "Summer", size: "md" };
  const warned = {
    ...hero,
    title: {
      __resolveType: "multivariate",
      variants: [
        { rule: { __resolveType: "always" }, value: { __resolveType: "lazy", value: "a" } },
        { rule: { __resolveType: "always" }, value: { __resolveType: "lazy", value: "b" } },
      ],
    },
  };

  it("marks a clean run with a green check, the counts green", async () => {
    const fixture = createFixture({
      ".deco/schema.gen.json": meta,
      ".deco/blocks/CMS.json": SETTINGS,
      ".deco/blocks/Hero.json": hero,
    });
    try {
      const out = recorder();
      expect(
        await runCli(["check", "--color"], {
          cwd: fixture.root,
          reporter: out,
          ...production(fixture),
        }),
      ).toBe(0);
      expect(out.text()).toBe(
        `${CHECKING}\n${green("✓")} 2 saved blocks checked: ${green("0 errors, 0 warnings")}`,
      );
      // Plain unless asked, and --no-color wins when it comes last.
      const plain = recorder();
      expect(
        await runCli(["check", "--color", "--no-color"], {
          cwd: fixture.root,
          reporter: plain,
          ...production(fixture),
        }),
      ).toBe(0);
      expect(plain.text()).toBe(`${CHECKING}\n2 saved blocks checked: 0 errors, 0 warnings`);
    } finally {
      fixture.remove();
    }
  });

  it("colours errors red and warnings yellow, with the same exit codes", async () => {
    const fixture = createFixture({
      ".deco/schema.gen.json": meta,
      ".deco/blocks/CMS.json": SETTINGS,
      ".deco/blocks/Promo.json": { __resolveType: "promo-banner" },
    });
    try {
      const out = recorder();
      expect(
        await runCli(["check", "--color"], {
          cwd: fixture.root,
          reporter: out,
          ...production(fixture),
        }),
      ).toBe(1);
      expect(out.lines.map((l) => l.level)).toEqual(["info", "error", "error"]);
      expect(out.text()).toBe(
        [
          CHECKING,
          bold(".deco/blocks/Promo.json"),
          `  ${red('no saved block or block type "promo-banner"')}`,
          `${red("✗")} 2 saved blocks checked: ${red("1 error")}, 0 warnings`,
        ].join("\n"),
      );

      fixture.write(".deco/blocks/Promo.json", warned);
      const ok = recorder();
      expect(
        await runCli(["check", "--color"], {
          cwd: fixture.root,
          reporter: ok,
          ...production(fixture),
        }),
      ).toBe(0);
      expect(ok.text()).toBe(
        [
          CHECKING,
          bold(".deco/blocks/Promo.json"),
          `  ${yellow("warning")}: ${dim("title.variants[1]")}: can never be picked: variants[0] has an always rule`,
          `${yellow("⚠")} 2 saved blocks checked: 0 errors, ${yellow("1 warning")}`,
        ].join("\n"),
      );
    } finally {
      fixture.remove();
    }
  });

  it("strips to the plain text, but for the status mark", () => {
    const problems: Problem[] = [
      { file: ".deco/blocks/A.json", path: "x", message: "m", severity: "error" },
      { file: ".deco/blocks/A.json", path: "", message: "n", severity: "warning" },
    ];
    // biome-ignore lint/suspicious/noControlCharactersInRegex: matching ANSI escapes
    const strip = (t: string) => t.replace(/\x1b\[\d+m/g, "");
    expect(strip(formatProblems(problems, true))).toBe(formatProblems(problems));
    expect(formatProblems(problems, true)).toContain(`  ${dim("x")}: ${red("m")}`);
  });
});

describe("the CMS settings block", () => {
  it("passes a CMS block with every section, variants included", () => {
    expect(
      run({
        CMS: {
          __resolveType: "cms-settings",
          telemetry: { enabled: true, metrics: true, errorSampleRate: 0.05, traceSampleRate: 0 },
          analytics: {
            __resolveType: "multivariate",
            variants: [
              {
                rule: { __resolveType: "always" },
                value: { __resolveType: "lazy", value: { enabled: false } },
              },
            ],
          },
        },
      }),
    ).toEqual([]);
  });

  it("reports out-of-range rates and unknown fields", () => {
    expect(
      lines(
        run({
          CMS: { __resolveType: "cms-settings", telemetry: { errorSampleRate: 2 }, nope: true },
        }),
      ),
    ).toEqual(expect.arrayContaining([expect.stringContaining("telemetry.errorSampleRate")]));
  });

  it("a leftover telemetry or analytics block fails, pointing at the CMS block", () => {
    const out = lines(
      run({
        Telemetry: { __resolveType: "telemetry", enabled: false },
        Analytics: { __resolveType: "analytics" },
      }),
    );
    expect(out).toHaveLength(2);
    for (const line of out) {
      expect(line).toMatch(
        /unknown block type "(telemetry|analytics)": the built-in is now the \w+ section of the "CMS" block/,
      );
    }
  });

  it("warns about a CMS block of another type, which is ignored as settings", () => {
    expect(lines(run({ CMS: hero }))).toEqual([
      'CMS.json warning "CMS" is the name of the CMS settings block (type "cms-settings"); this one is ignored as settings, so rename it',
    ]);
  });

  it("cms-settings is a reserved name", () => {
    expect(lines(run({ "cms-settings": { __resolveType: "cms-settings" } }))).toEqual([
      'cms-settings.json saved block "cms-settings" has the name of a built-in block',
    ]);
  });
});

describe("the saved block experiments and the experiment rule", () => {
  const experiments = { __resolveType: "split-traffic", "buy-button": 50, "hero-copy": 0 };
  const rule = (name: string) => ({ __resolveType: "experiment", name });
  const test = (ruleName: string) => ({
    __resolveType: "multivariate",
    variants: [
      { rule: rule(ruleName), value: { __resolveType: "lazy", value: [hero] } },
      { rule: { __resolveType: "always" }, value: { __resolveType: "lazy", value: [] } },
    ],
  });

  it("passes an experiments block of whole percentages and rules naming its tests", () => {
    expect(run({ experiments, HomePage: page(test("buy-button") as never) })).toEqual([]);
  });

  it("reports a percentage that is not a whole number from 0 to 100 as an error", () => {
    const out = lines(
      run({ experiments: { __resolveType: "split-traffic", a: 101, b: -1, c: 10.5, d: "50" } }),
    );
    for (const name of ["a", "b", "c", "d"]) {
      expect(
        out.some((line) => line.startsWith(`experiments.json ${name}:`)),
        name,
      ).toBe(true);
    }
    expect(out.every((line) => !line.includes("warning"))).toBe(true); // errors
  });

  it("warns about an experiments block of another type, which turns every rule off", () => {
    expect(lines(run({ experiments: hero }))).toEqual([
      'experiments.json warning "experiments" is the saved block every experiment rule reads, of type "split-traffic"; with type "hero" every experiment rule is false',
    ]);
  });

  it("warns on each test it reads as within another, so a saved name with a / doesn't change meaning silently", () => {
    const out = lines(
      run({
        experiments: {
          __resolveType: "split-traffic",
          checkout: 50,
          "checkout/v2": 50,
          "checkout/v2/copy": 50,
          "home/hero": 50,
        },
      }),
    );
    expect(out).toEqual([
      'experiments.json warning checkout/v2: "checkout/v2" is a test within "checkout": it runs only for the visitors in "checkout", and its percentage is a share of them; if the two are separate tests, rename it so it doesn\'t start with "checkout/"',
      'experiments.json warning checkout/v2/copy: "checkout/v2/copy" is a test within "checkout/v2": it runs only for the visitors in "checkout/v2", and its percentage is a share of them; if the two are separate tests, rename it so it doesn\'t start with "checkout/v2/"',
    ]);
  });

  it("fails a rule naming a test the experiments block doesn't have", () => {
    expect(lines(run({ experiments, Rule: rule("gone") }))).toEqual([
      'Rule.json name: no test "gone" in the saved block "experiments": this rule is always false',
    ]);
    // With no experiments block at all, every experiment rule names a missing test.
    expect(lines(run({ Rule: rule("buy-button") }))).toEqual([
      'Rule.json name: no test "buy-button" in the saved block "experiments": this rule is always false',
    ]);
    // A saved rule is reported once, where it is saved.
    expect(
      lines(
        run({
          experiments,
          GoneRule: rule("gone"),
          Banner: {
            __resolveType: "multivariate",
            variants: [
              { rule: { __resolveType: "GoneRule" }, value: { __resolveType: "lazy", value: "x" } },
            ],
          },
        }),
      ),
    ).toEqual([
      'GoneRule.json name: no test "gone" in the saved block "experiments": this rule is always false',
    ]);
  });

  it("passes a section prop that takes the whole experiments block", async () => {
    const fixture = createFixture({
      "src/hero.tsx": `
export interface Props { title: string; experiments?: Record<string, boolean> }
export default function Hero(props: Props) { return <div>{props.title}</div>; }`,
      ".deco/index.ts": `import Hero from "../src/hero"; export default { hero: Hero };`,
    });
    try {
      const { meta: own } = await generateSchema(decoPaths(fixture.root));
      const section = (value: unknown) => ({
        __resolveType: "hero",
        title: "Hi",
        experiments: value,
      });
      expect(
        lines(
          checkContent(
            own,
            saved({
              experiments,
              HomePage: page([section({ __resolveType: "experiments" })]),
            }),
          ),
        ),
      ).toEqual([]);
      // A plain map still fits; a map of something else doesn't.
      expect(lines(checkContent(own, saved({ HomePage: page([section({ a: true })]) })))).toEqual(
        [],
      );
      expect(
        lines(checkContent(own, saved({ HomePage: page([section({ a: "yes" })]) }))).length,
      ).toBeGreaterThan(0);
    } finally {
      fixture.remove();
    }
  }, 30_000);

  it("split-traffic and experiment are reserved names; experiments is not", () => {
    expect(lines(run({ experiments, "split-traffic": { ...experiments } }))).toContain(
      'split-traffic.json saved block "split-traffic" has the name of a built-in block',
    );
    expect(lines(run({ experiments, experiment: rule("buy-button") }))).toContain(
      'experiment.json saved block "experiment" has the name of a built-in block',
    );
    expect(lines(run({ experiments })).some((line) => line.includes("name of a built-in"))).toBe(
      false,
    );
  });

  it("warns when the block map defines experiment or split-traffic, which replaces the built-in", () => {
    const own = structuredClone(meta);
    own.manifest.blocks.matchers.experiment = {
      ...own.manifest.blocks.matchers.experiment,
      namespace: "site",
    };
    expect(lines(checkContent(own, saved({})))).toEqual([
      `.deco/schema.gen.json warning experiment: the block map has its own "experiment", in place of the built-in: Studio's A/B test rules rely on it, each naming a test of the saved block experiments. If that's intended, keep the built-in's fields; to use the built-in again, rename yours`,
    ]);
  });
});

describe("the saved block campaigns and the campaign rule", () => {
  const campaigns = {
    __resolveType: "calendar",
    "black-friday": { start: "2026-11-27T00:00:00-03:00", end: "2026-12-01T23:59:59-03:00" },
    "always-on": {},
  };
  const rule = (name: string) => ({ __resolveType: "campaign", name });
  const banner = (r: unknown) => ({
    __resolveType: "multivariate",
    variants: [
      { rule: r, value: { __resolveType: "lazy", value: [hero] } },
      { rule: { __resolveType: "always" }, value: { __resolveType: "lazy", value: [] } },
    ],
  });

  it("passes a campaigns block of windows and rules naming its campaigns", () => {
    expect(run({ campaigns, HomePage: page(banner(rule("black-friday")) as never) })).toEqual([]);
  });

  it("passes a section prop that takes the whole campaigns block", async () => {
    const fixture = createFixture({
      "src/hero.tsx": `
export interface Props { title: string; campaigns?: Record<string, boolean> }
export default function Hero(props: Props) { return <div>{props.title}</div>; }`,
      ".deco/index.ts": `import Hero from "../src/hero"; export default { hero: Hero };`,
    });
    try {
      const { meta: own } = await generateSchema(decoPaths(fixture.root));
      const section = {
        __resolveType: "hero",
        title: "Hi",
        campaigns: { __resolveType: "campaigns" },
      };
      expect(lines(checkContent(own, saved({ campaigns, HomePage: page([section]) })))).toEqual([]);
    } finally {
      fixture.remove();
    }
  }, 30_000);

  it("warns about a campaigns block of another type, which turns every campaign rule off", () => {
    expect(lines(run({ campaigns: hero }))).toEqual([
      'campaigns.json warning "campaigns" is the saved block every campaign rule reads, of type "calendar"; with type "hero" every campaign rule is false',
    ]);
  });

  it("fails a rule naming a campaign the campaigns block doesn't have", () => {
    expect(lines(run({ campaigns, Rule: rule("gone") }))).toEqual([
      'Rule.json name: no campaign "gone" in the saved block "campaigns": this rule is always false',
    ]);
    expect(lines(run({ Rule: rule("black-friday") }))).toEqual([
      'Rule.json name: no campaign "black-friday" in the saved block "campaigns": this rule is always false',
    ]);
  });

  it("rejects the old date rule, saying what to write: a campaign rule naming the campaign, its inline dates moved into one", () => {
    const inline = { __resolveType: "date", start: "2026-11-27", end: "2026-12-01" };
    expect(lines(run({ campaigns, HomePage: page(banner(inline) as never) }))).toEqual([
      'HomePage.json sections.variants[0].rule: unknown block type "date": this date rule has its dates inline; move them into a campaign of the saved block "campaigns" (type "calendar") and write { "__resolveType": "campaign", "name": … } naming it',
    ]);
    expect(
      lines(run({ campaigns, Rule: { __resolveType: "date", campaign: "black-friday" } })),
    ).toEqual([
      'Rule.json unknown block type "date": the date rule is now "campaign", so write { "__resolveType": "campaign", "name": "black-friday" }',
    ]);
  });

  it("rejects the old date-windows type, saying it is calendar now", () => {
    expect(lines(run({ campaigns: { ...campaigns, __resolveType: "date-windows" } }))).toContain(
      'campaigns.json unknown block type "date-windows": the built-in is now "calendar": set the saved block "campaigns" to { "__resolveType": "calendar", … }',
    );
  });

  it("warns about a campaign rule naming no campaign: it is always false", () => {
    expect(lines(run({ campaigns, Rule: { __resolveType: "campaign" } }))).toContain(
      'Rule.json warning this campaign rule names no campaign, so it is always false: name a campaign of the saved block "campaigns" (name)',
    );
  });

  it("warns about a campaign whose end isn't after its start", () => {
    const backwards = {
      __resolveType: "calendar",
      sale: { start: "2026-12-01T00:00:00Z", end: "2026-11-27T00:00:00Z" },
      flash: { start: "2026-12-01T00:00:00Z", end: "2026-12-01T00:00:00Z" },
    };
    expect(lines(run({ campaigns: backwards }))).toEqual([
      'campaigns.json warning flash.end: the campaign "flash" ends before it starts, so it never runs: set an end after the start',
      'campaigns.json warning sale.end: the campaign "sale" ends before it starts, so it never runs: set an end after the start',
    ]);
  });

  it("rejects a bound without an offset, a date alone included: it never runs; the message says to add the store's offset", () => {
    const local = {
      __resolveType: "calendar",
      sale: { start: "2026-11-27T00:00:00", end: "2026-12-01T00:00Z" },
      day: { start: "2026-11-27T00:00:00+00:00", end: "2026-11-28T00:00:00.5Z" },
      dates: { start: "2026-11-27", end: "2026-11-28 09:30" },
      spaced: { start: "2026-11-27 09:30z" },
    };
    expect(lines(run({ campaigns: local }))).toEqual([
      'campaigns.json dates.start: the campaign "dates" starts at "2026-11-27", a date without a time or offset, so it never runs: add the time and your store\'s offset, like "2026-11-27T00:00-03:00"',
      'campaigns.json dates.end: the campaign "dates" ends at "2026-11-28 09:30", which has no offset, so it never runs: add your store\'s offset, like "2026-11-28T09:30-03:00"',
      'campaigns.json sale.start: the campaign "sale" starts at "2026-11-27T00:00:00", which has no offset, so it never runs: add your store\'s offset, like "2026-11-27T00:00:00-03:00"',
      'campaigns.json spaced.start: the campaign "spaced" starts at "2026-11-27 09:30z", which isn\'t written as a campaign reads it, so it never runs: write the date, "T", the time and the offset as Z or ±hh:mm, like "2026-11-27T09:30Z"',
    ]);
  });

  it("checks the dates of every calendar block wherever it is: inline in a section's props, another saved block, a reference's overrides", async () => {
    const fixture = createFixture({
      "src/hero.tsx": `
export interface Props { title: string; campaigns?: Record<string, boolean> }
export default function Hero(props: Props) { return <div>{props.title}</div>; }`,
      ".deco/index.ts": `import Hero from "../src/hero"; export default { hero: Hero };`,
    });
    try {
      const { meta: own } = await generateSchema(decoPaths(fixture.root));
      const inline = {
        __resolveType: "hero",
        title: "Hi",
        campaigns: {
          __resolveType: "calendar",
          sale: { start: "2026-11-27T00:00:00", end: "2026-11-26T00:00Z" },
        },
      };
      const overridden = {
        __resolveType: "hero",
        title: "Hi",
        campaigns: { __resolveType: "campaigns", flash: { start: "2026-11-27" } },
      };
      const promo = { __resolveType: "calendar", week: { end: "2026-12-01 10:00" } };
      expect(
        lines(
          checkContent(
            own,
            saved({
              campaigns,
              promo,
              HomePage: page([inline]),
              Other: page([overridden], { path: "/other" }),
            }),
          ),
        ),
      ).toEqual([
        'HomePage.json sections[0].campaigns.sale.start: the campaign "sale" starts at "2026-11-27T00:00:00", which has no offset, so it never runs: add your store\'s offset, like "2026-11-27T00:00:00-03:00"',
        `Other.json sections[0].campaigns: ${overridesMessage("campaigns", ["flash"], "calendar", "black-friday, always-on")}`,
        'Other.json sections[0].campaigns.flash.start: the campaign "flash" starts at "2026-11-27", a date without a time or offset, so it never runs: add the time and your store\'s offset, like "2026-11-27T00:00-03:00"',
        'promo.json week.end: the campaign "week" ends at "2026-12-01 10:00", which has no offset, so it never runs: add your store\'s offset, like "2026-12-01T10:00-03:00"',
      ]);
      // A readable window inline passes, and one ending before it starts is a warning there too.
      inline.campaigns.sale.start = "2026-11-27T00:00:00-03:00";
      expect(lines(checkContent(own, saved({ campaigns, HomePage: page([inline]) })))).toEqual([
        'HomePage.json warning sections[0].campaigns.sale.end: the campaign "sale" ends before it starts, so it never runs: set an end after the start',
      ]);
    } finally {
      fixture.remove();
    }
  }, 30_000);

  it("calendar and campaign are reserved names; campaigns is not", () => {
    expect(lines(run({ campaigns, calendar: { ...campaigns } }))).toContain(
      'calendar.json saved block "calendar" has the name of a built-in block',
    );
    expect(lines(run({ campaigns, campaign: rule("black-friday") }))).toContain(
      'campaign.json saved block "campaign" has the name of a built-in block',
    );
    expect(lines(run({ campaigns })).some((line) => line.includes("name of a built-in"))).toBe(
      false,
    );
  });

  it("warns when the block map defines campaign or calendar, which replaces the built-in", () => {
    const own = structuredClone(meta);
    own.manifest.blocks.matchers.campaign = {
      ...own.manifest.blocks.matchers.campaign,
      namespace: "site",
    };
    own.manifest.blocks.content.calendar = {
      ...own.manifest.blocks.content.calendar,
      namespace: "site",
    };
    expect(lines(checkContent(own, saved({})))).toEqual([
      `.deco/schema.gen.json warning campaign: the block map has its own "campaign", in place of the built-in: Studio's campaign rules rely on it, each naming a campaign of the saved block campaigns. If that's intended, keep the built-in's fields; to use the built-in again, rename yours`,
      `.deco/schema.gen.json warning calendar: the block map has its own "calendar", in place of the built-in: the saved block campaigns relies on it, and Studio's Campaigns view edits its dates. If that's intended, keep the built-in's fields; to use the built-in again, rename yours`,
    ]);
  });

  it("warns for every built-in the block map replaces, naming what relies on it", () => {
    const own = structuredClone(meta);
    const groups = own.manifest.blocks as Record<string, Record<string, { namespace?: string }>>;
    const replaced: string[] = [];
    for (const name of BUILT_IN_BLOCKS) {
      const group = Object.values(groups).find((entries) => Object.hasOwn(entries, name));
      expect(group, name).toBeDefined();
      group![name] = { ...group![name], namespace: "site" };
      replaced.push(name);
    }
    expect(replaced).toHaveLength(12);
    const warnings = lines(checkContent(own, saved({})));
    expect(warnings).toHaveLength(12);
    for (const name of BUILT_IN_BLOCKS) {
      expect(BUILT_IN_USES[name], name).toBeTruthy();
      expect(warnings).toContain(
        `.deco/schema.gen.json warning ${name}: the block map has its own "${name}", in place of the built-in: ${BUILT_IN_USES[name]}. If that's intended, keep the built-in's fields; to use the built-in again, rename yours`,
      );
    }
    // A built-in left alone is never named.
    expect(lines(checkContent(meta, saved({})))).toEqual([]);
  });
});

describe("the redirects block (one block holds every rule)", () => {
  const rule = { from: "/old", to: "/new", permanent: true };

  it("passes one redirects block, in either rule shape", () => {
    expect(
      lines(
        run({
          Redirects: {
            __resolveType: "redirects",
            redirects: [rule, { from: "/a", to: "/b", permanent: false, status: 307 }],
          },
        }),
      ),
    ).toEqual([]);
  });

  it("warns about a v7 website/loaders/redirects.ts block: not routed on v8, fold it into Redirects", () => {
    const problems = run({
      Redirects: {
        __resolveType: "website/loaders/redirects.ts",
        redirects: [{ from: "/old", to: "/new", type: "permanent" }],
      },
    });
    // A warning only: the type has no alias, but that's not reported as an unknown type.
    expect(lines(problems)).toEqual([
      'Redirects.json warning v7 redirect block (type website/loaders/redirects.ts) isn\'t routed: v8 routes only a block typed "redirects". Fold its rules into the "Redirects" block (type "redirects"; v7\'s type permanent is permanent: true) and delete it',
    ]);
    expect(problems.every((p) => p.severity === "warning")).toBe(true);
  });

  it("a v7 redirects block isn't the routed one: a redirects-typed block after it is", () => {
    expect(
      lines(
        run({
          A: { __resolveType: "website/loaders/redirects.ts", redirects: [] },
          Redirects: { __resolveType: "redirects", redirects: [rule] },
        }),
      ),
    ).toEqual([
      'A.json warning v7 redirect block (type website/loaders/redirects.ts) isn\'t routed: v8 routes only a block typed "redirects". Fold its rules into the "Redirects" block (type "redirects"; v7\'s type permanent is permanent: true) and delete it',
    ]);
  });

  it("warns about every per-rule redirect block: it resolves, but isn't routed", () => {
    expect(
      lines(
        run({
          Old: { __resolveType: "redirect", ...rule },
          Legacy: {
            __resolveType: "website/loaders/redirect.ts",
            redirect: { from: "/legacy", to: "/new", type: "permanent" },
          },
        }),
      ),
    ).toEqual([
      'Legacy.json warning v7 redirect block (type website/loaders/redirect.ts) isn\'t routed: v8 routes only a block typed "redirects". Fold its rules into the "Redirects" block (type "redirects"; v7\'s type permanent is permanent: true) and delete it',
      "Old.json warning not routed; move it into the redirects block",
    ]);
  });

  it("warns about a second redirects block: only the first, in code-unit name order, is routed", () => {
    expect(
      lines(
        run({
          b: { __resolveType: "redirects", redirects: [] },
          Redirects: { __resolveType: "redirects", redirects: [rule] },
        }),
      ),
    ).toEqual([
      'b.json warning another redirects block, "Redirects", is the one routed; this one is ignored. Move its rules there',
    ]);
  });

  it("redirects is a reserved name: the redirects block is named Redirects", () => {
    expect(lines(run({ redirects: { __resolveType: "redirects", redirects: [] } }))).toContain(
      'redirects.json saved block "redirects" has the name of a built-in block',
    );
  });
});

describe("references a delete leaves behind", () => {
  // Studio deletes a block, test or campaign without rewriting its uses: deco check reports them.
  const experiments = { __resolveType: "split-traffic", "buy-button": 50 };
  const campaigns = { __resolveType: "calendar", "black-friday": {} };
  const lazy = (value: unknown) => ({ __resolveType: "lazy", value });
  const home = page([
    { __resolveType: "GoneSection" },
    {
      __resolveType: "multivariate",
      variants: [
        { rule: { __resolveType: "experiment", name: "gone-test" }, value: lazy(hero) },
        {
          rule: { __resolveType: "campaign", name: "gone-campaign" },
          value: lazy({ __resolveType: "GoneBanner" }),
        },
        { rule: { __resolveType: "GoneRule" }, value: lazy(hero) },
      ],
    },
  ]);

  it("fails each at its path: a missing block, saved rule, test or campaign", () => {
    expect(lines(run({ experiments, campaigns, HomePage: home }))).toEqual([
      'HomePage.json sections[0]: no saved block or block type "GoneSection"',
      'HomePage.json sections[1].variants[0].rule.name: no test "gone-test" in the saved block "experiments": this rule is always false',
      'HomePage.json sections[1].variants[1].rule.name: no campaign "gone-campaign" in the saved block "campaigns": this rule is always false',
      'HomePage.json sections[1].variants[1].value.value: no saved block or block type "GoneBanner"',
      'HomePage.json sections[1].variants[2].rule: no saved block or block type "GoneRule"',
    ]);
  });

  it("exits 1 for a missing test or campaign alone", () => {
    for (const rule of [
      { __resolveType: "experiment", name: "gone-test" },
      { __resolveType: "campaign", name: "gone-campaign" },
    ]) {
      const fixture = createFixture({
        ".deco/schema.gen.json": meta,
        ".deco/blocks/experiments.json": experiments,
        ".deco/blocks/campaigns.json": campaigns,
        ".deco/blocks/Banner.json": {
          ...hero,
          title: { __resolveType: "multivariate", variants: [{ rule, value: lazy("x") }] },
        },
      });
      try {
        const out = recorder();
        expect(check({ cwd: fixture.root, reporter: out }), rule.__resolveType).toBe(1);
        expect(out.lines.at(-1)?.message).toBe("3 saved blocks checked: 1 error, 0 warnings");
      } finally {
        fixture.remove();
      }
    }
  });

  it("passes the same page once they are back", () => {
    const back = {
      experiments: { ...experiments, "gone-test": 50 },
      campaigns: { ...campaigns, "gone-campaign": {} },
      GoneSection: hero,
      GoneBanner: hero,
      GoneRule: { __resolveType: "always" },
      HomePage: home,
    };
    expect(lines(run(back))).toEqual([]);
  });
});
