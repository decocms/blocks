/**
 * `deco check`: validates every saved block against `.deco/schema.gen.json`,
 * as both are on disk (spec: checking; internals › How deco check works). It
 * writes nothing, generates no schema and loads no TypeScript.
 *
 * Validation is a walk over each saved block that dispatches on
 * `__resolveType`, plus a JSON Schema validator (Ajv) for the props of each
 * block it meets:
 *
 * - the walk resolves each name (block type, built-in, alias or saved block),
 *   checks that the block fits the field it sits in (by the field's list of
 *   functions whose return type fits it), and handles the structural blocks
 *   (`multivariate`, `lazy`) and references;
 * - Ajv checks one block's props at a time. Its schema is the generated one
 *   with every field also accepting any block, so nested blocks never show up
 *   as union noise in the parent: the walk checks them on their own, against
 *   their own type's schema.
 */

import fs from "node:fs";
import { Ajv, type ValidateFunction } from "ajv";
import { BLOCKS_MAJOR } from "../../../protocol/types.ts";
import {
  CALENDAR_TYPE,
  CAMPAIGN_RULE,
  CAMPAIGNS_BLOCK,
  campaignTime,
} from "../../builtins/campaigns.ts";
import { REDIRECTS_TYPE, SETTINGS_BLOCK, SETTINGS_TYPE } from "../../builtins/data.ts";
import {
  EXPERIMENT_RULE,
  EXPERIMENTS_BLOCK,
  SPLIT_TRAFFIC_TYPE,
} from "../../builtins/experiments.ts";
import { isBlock, own } from "../../json.ts";
import { findRouteConflicts } from "../../matchRoute.ts";
import { parentTest } from "../../nested.ts";
import { BUILT_IN_BLOCKS, BUILT_IN_USES, isBuiltIn, storesPlainVariants } from "../builtins.ts";
import { paint } from "../color.ts";
import { readSavedBlocks, type SavedBlocks } from "../content.ts";
import { consoleReporter, type Reporter } from "../log.ts";
import { CliError, decoPaths, findDecoRoot } from "../root.ts";
import type { DecoMeta } from "../schema/generate.ts";
import { SECTION_REF_KEY, toBase64 } from "../schema/typeToSchema.ts";
import { BLOCK_DEF, joinPath, rewriteErrors } from "./messages.ts";

export interface Problem {
  /** The saved block's file, relative to the root: `.deco/blocks/HomePage.json`. */
  file: string;
  /** Where in the block, like `sections[2].title`; empty for the block itself. */
  path: string;
  message: string;
  severity: "error" | "warning";
}

type Json = any;
const DOC_ID = "deco";
/** The per-rule redirect type: it resolves, but routing reads only the redirects block. */
const REDIRECT_TYPE = "redirect";
/**
 * v7's redirect block types, per-rule and list: v8 routes neither (only a
 * block typed `redirects`), so their rules belong in the Redirects block.
 * `website/loaders/redirect.ts` still resolves (an alias of `redirect`);
 * `website/loaders/redirects.ts` has no alias.
 */
const V7_REDIRECT_TYPES: ReadonlySet<string> = new Set([
  "website/loaders/redirect.ts",
  "website/loaders/redirects.ts",
]);
/** The block routing reads its redirects from, canonically. */
const REDIRECTS_BLOCK = "Redirects";

/** JSON-parsed objects only, so any non-array object is a plain one. */
function isObject(value: unknown): value is Record<string, Json> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function resolveTypeEnum(schema: Json): string[] | null {
  const prop = schema?.properties?.__resolveType;
  return Array.isArray(prop?.enum) ? prop.enum : null;
}

/** A `lazy` block's shape inline in a field: the field is `Lazy<T>`. */
function isLazyShape(schema: Json): boolean {
  const e = resolveTypeEnum(schema);
  return !!e && e.length === 1 && e[0] === "lazy" && !!schema.properties.value;
}

/**
 * Nobody filled this in: nothing at all, or an object of only such values (what
 * a form leaves when each field of a group is cleared). `0`, `false`, a list
 * with items and a block are values.
 */
function isBlank(value: Json): boolean {
  if (value === undefined || value === null) return true;
  if (typeof value === "string") return value.trim() === "";
  if (Array.isArray(value)) return value.length === 0;
  return isObject(value) && Object.values(value).every(isBlank);
}

/** The definition key of a block type, if `schema` is a block type's definition. */
function blockDefinitionName(schema: Json): string | null {
  const e = resolveTypeEnum(schema);
  return e && e.length === 1 && typeof schema.title === "string" && !schema.format ? e[0] : null;
}

/** Where a secret goes instead of a block. */
const SECRETS_MOVED =
  "secrets live in your deploy platform's secrets, not in content: read the value in your site's code and pass it as a param, then delete this block; see /next/built-in-blocks#secrets";

/** Prerelease built-ins folded into the CMS settings block, or renamed, with no alias. */
const FOLDED_BUILT_INS: Record<string, string> = {
  telemetry: `the built-in is now the telemetry section of the "${SETTINGS_BLOCK}" block (type "${SETTINGS_TYPE}"); see /next/renames-and-migrations#site-settings`,
  analytics: `the built-in is now the analytics section of the "${SETTINGS_BLOCK}" block (type "${SETTINGS_TYPE}"); see /next/renames-and-migrations#site-settings`,
  "date-windows": `the built-in is now "${CALENDAR_TYPE}": set the saved block "${CAMPAIGNS_BLOCK}" to { "__resolveType": "${CALENDAR_TYPE}", … }`,
  secret: SECRETS_MOVED,
  "website/loaders/secret.ts": SECRETS_MOVED,
};

/**
 * A `__resolveType` that names no block type, built-in, alias or saved block:
 * what a delete leaves behind (a section, banner or saved rule), or a block
 * type the site doesn't export. Block types are bare keys too, so the check
 * can't tell which and names both.
 */
function missingName(name: string): string {
  return `no saved block or block type "${name}"`;
}

/** A `CMS` block saved with preview hosts, which Studio keeps now (in the release it publishes). */
const PREVIEW_FIELD_GONE =
  "the site editor now keeps the addresses this site can be previewed on, so this field isn't read any more: you can delete it";

/** The prerelease `date` rule, which the `campaign` rule replaced. */
const OLD_DATE_RULE = "date";

/**
 * What to write instead of a prerelease `date` rule: one naming a campaign
 * becomes a `campaign` rule; one with its dates inline moves them into a
 * campaign first.
 */
function oldDateRuleProblem(block: Record<string, Json>): string {
  const rule = `{ "__resolveType": "${CAMPAIGN_RULE}", "name": … }`;
  if (typeof block.campaign === "string") {
    return `unknown block type "${OLD_DATE_RULE}": the date rule is now "${CAMPAIGN_RULE}", so write { "__resolveType": "${CAMPAIGN_RULE}", "name": ${JSON.stringify(block.campaign)} }`;
  }
  if ("start" in block || "end" in block) {
    return `unknown block type "${OLD_DATE_RULE}": this date rule has its dates inline; move them into a campaign of the saved block "${CAMPAIGNS_BLOCK}" (type "${CALENDAR_TYPE}") and write ${rule} naming it`;
  }
  return `unknown block type "${OLD_DATE_RULE}": the date rule is now "${CAMPAIGN_RULE}": write ${rule} naming a campaign of the saved block "${CAMPAIGNS_BLOCK}"`;
}

// ---------------------------------------------------------------------------
// The validation document: the schema, with every field also accepting a block
// ---------------------------------------------------------------------------

const BLOCK_REF = { $ref: `${DOC_ID}#/definitions/${BLOCK_DEF}` };

function absoluteRef(ref: string): string {
  return ref.startsWith("#") ? `${DOC_ID}${ref}` : ref;
}

class ValidationDocument {
  readonly doc: Json;
  private readonly map = new WeakMap<object, object>();

  /** Block types' definition keys: a ref to one only ever holds a block. */
  private readonly blockKeys: Set<string>;

  constructor(meta: DecoMeta) {
    this.blockKeys = new Set(
      Object.entries(meta.schema.definitions)
        .filter(([, def]) => blockDefinitionName(def) !== null)
        .map(([key]) => key),
    );
    const definitions: Record<string, Json> = {};
    for (const [key, def] of Object.entries(meta.schema.definitions)) {
      definitions[key] = this.transform(def, false, true);
    }
    definitions[BLOCK_DEF] = {
      type: "object",
      required: ["__resolveType"],
      properties: { __resolveType: { type: "string" } },
    };
    const root: Record<string, Json> = {};
    for (const [key, union] of Object.entries(meta.schema.root ?? {})) {
      root[key] = this.transform(union, false, true);
    }
    this.doc = { $id: DOC_ID, definitions, root };
  }

  /** The transformed counterpart of a schema node of the generated schema. */
  counterpart(node: object): object | undefined {
    return this.map.get(node);
  }

  private transform(node: Json, wrap: boolean, top = false): Json {
    if (!isObject(node)) return node;
    // Fields that hold a structural block (Lazy<T>), as a field or a list
    // item, are entirely the walk's job: it reports a plain value there and
    // checks a block on its own. Ajv accepts anything in them.
    if (!top && isLazyShape(node)) {
      // Still register the lazy value's form: the walk validates it.
      this.transform(node.properties.value, true);
      return {};
    }
    const copy: Record<string, Json> = {};
    for (const [k, v] of Object.entries(node)) {
      switch (k) {
        case "$ref": {
          // Only a block can fill a ref to a block type or a root union, and
          // the walk checks blocks itself: here it's just "any block".
          const ref = String(v);
          const toBlock =
            ref.startsWith("#/root/") ||
            (ref.startsWith("#/definitions/") &&
              this.blockKeys.has(ref.slice("#/definitions/".length)));
          copy.$ref = toBlock ? BLOCK_REF.$ref : absoluteRef(ref);
          break;
        }
        case "properties":
        case "patternProperties":
          copy[k] = Object.fromEntries(
            Object.entries(v as Record<string, Json>).map(([p, s]) => [p, this.transform(s, true)]),
          );
          break;
        case "items":
          copy.items = Array.isArray(v)
            ? v.map((s) => this.transform(s, true))
            : this.transform(v, true);
          break;
        case "additionalProperties":
          copy.additionalProperties = isObject(v) ? this.transform(v, true) : v;
          break;
        case "anyOf":
        case "allOf":
        case "oneOf":
          copy[k] = (v as Json[]).map((s) => this.transform(s, false));
          break;
        case "not":
        case "if":
        case "then":
        case "else":
          copy[k] = this.transform(v, false);
          break;
        case "nullable":
        case "inputSchema":
          break;
        default:
          copy[k] = v;
      }
    }
    // A field the code doesn't declare is an error: the site editor drops it
    // on the next save. Keys starting with _, $ or @ are never fields.
    if (
      copy.properties &&
      copy.additionalProperties === undefined &&
      !copy.allOf &&
      !copy.patternProperties
    ) {
      copy.additionalProperties = false;
      copy.patternProperties = { "^[_$@]": {} };
    }
    this.map.set(node, copy);
    let result: Json = copy;
    if (node.nullable === true) result = { anyOf: [copy, { type: "null" }] };
    if (wrap) result = { anyOf: [result, BLOCK_REF] };
    return result;
  }
}

// ---------------------------------------------------------------------------
// Formats
// ---------------------------------------------------------------------------

const DATE = /^(\d{4})-(\d{2})-(\d{2})$/;
const TIME = /^\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?$/i;

function isDate(value: string): boolean {
  const m = DATE.exec(value);
  if (!m) return false;
  const [year, month, day] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const d = new Date(Date.UTC(year, month - 1, day));
  return d.getUTCFullYear() === year && d.getUTCMonth() === month - 1 && d.getUTCDate() === day;
}

/**
 * The formats `deco check` enforces: the standard ones the schema's widgets
 * write (`@format date`, `date-time`, `uri`). A date-time is a date, `T` (or a
 * space) and a time whose seconds and zone are optional: content written by
 * hand or by older tools may leave them out (the site editor's date-time
 * picker saves the offset, as in `2026-11-27T00:00:00-03:00`). A campaign
 * bound needs the offset, which `unreadableBound` checks. Every other format names a
 * site-editor widget (`image-uri`, `color`, `rich-text`, …), not a rule, so it
 * accepts any string.
 */
const STANDARD_FORMATS: Record<string, (value: string) => boolean> = {
  date: isDate,
  "date-time": (value) => {
    const at = value.search(/[Tt ]/);
    return at === 10 && isDate(value.slice(0, 10)) && TIME.test(value.slice(11));
  },
  uri: (value) => /^[a-z][a-z0-9+.-]*:/i.test(value) && URL.canParse(value),
};

/** The offset the examples in campaign messages show (São Paulo), to replace with the store's own. */
const CAMPAIGN_EXAMPLE_OFFSET = "-03:00";

/**
 * Why `deco check` rejects a campaign bound the runtime can't read
 * (`campaignTime` is null), or null when it reads or is left to the generic
 * date-time format error (not a date at all). A date or a date-time without
 * an offset names a different moment depending on where it is read, so the
 * message says to add the store's offset.
 */
function unreadableBound(campaign: string, bound: "start" | "end", value: unknown): string | null {
  if (typeof value !== "string" || value === "" || campaignTime(value) !== null) return null;
  const verb = bound === "start" ? "starts" : "ends";
  const what = `the campaign "${campaign}" ${verb} at ${JSON.stringify(value)}`;
  if (isDate(value)) {
    const like = `${value}T00:00${CAMPAIGN_EXAMPLE_OFFSET}`;
    return `${what}, a date without a time or offset, so it never runs: add the time and your store's offset, like ${JSON.stringify(like)}`;
  }
  if (!STANDARD_FORMATS["date-time"]?.(value)) return null;
  const iso = `${value.slice(0, 10)}T${value.slice(11)}`;
  if (!/(?:z|[+-]\d{2}:?\d{2})$/i.test(value)) {
    const like = `${iso}${CAMPAIGN_EXAMPLE_OFFSET}`;
    return `${what}, which has no offset, so it never runs: add your store's offset, like ${JSON.stringify(like)}`;
  }
  const fixed = iso.replace(/z$/i, "Z").replace(/([+-]\d{2})(\d{2})$/, "$1:$2");
  const like = campaignTime(fixed) === null ? `${value.slice(0, 10)}T00:00Z` : fixed;
  return `${what}, which isn't written as a campaign reads it, so it never runs: write the date, "T", the time and the offset as Z or ±hh:mm, like ${JSON.stringify(like)}`;
}

function formatsFor(doc: Json): Record<string, true | ((value: string) => boolean)> {
  const formats: Record<string, true | ((value: string) => boolean)> = { ...STANDARD_FORMATS };
  const seen = new Set<object>();
  const visit = (node: Json) => {
    if (node === null || typeof node !== "object" || seen.has(node)) return;
    seen.add(node);
    if (
      !Array.isArray(node) &&
      typeof node.format === "string" &&
      !Object.hasOwn(formats, node.format)
    ) {
      formats[node.format] = true;
    }
    for (const value of Object.values(node)) visit(value);
  };
  visit(doc);
  return formats;
}

// ---------------------------------------------------------------------------
// The checker
// ---------------------------------------------------------------------------

interface Context {
  file: string;
  problems: Problem[];
}

class Checker {
  private readonly ajv: Ajv;
  private readonly validation: ValidationDocument;
  private readonly validators = new WeakMap<object, ValidateFunction>();
  private readonly groupOf = new Map<string, string>();
  private readonly aliases: Record<string, string>;
  private readonly definitions: Record<string, Json>;

  constructor(
    private readonly meta: DecoMeta,
    private readonly saved: SavedBlocks,
  ) {
    this.definitions = meta.schema?.definitions ?? {};
    this.aliases = meta.aliases ?? {};
    for (const [group, entries] of Object.entries(meta.manifest?.blocks ?? {})) {
      for (const key of Object.keys(entries)) {
        if (!this.groupOf.has(key)) this.groupOf.set(key, group);
      }
    }
    this.validation = new ValidationDocument(meta);
    this.ajv = new Ajv({
      strict: false,
      allErrors: true,
      allowUnionTypes: true,
      formats: formatsFor(this.validation.doc),
    });
    this.ajv.addSchema(this.validation.doc);
  }

  /** The block type a name calls, after the alias table; null if it isn't one. */
  private canonicalType(name: string): string | null {
    const target = own(this.aliases, name) ?? name;
    if (this.groupOf.has(target) || this.groupOf.has(name)) return target;
    return isBuiltIn(target) ? target : null;
  }

  private definitionOf(name: string): Json | undefined {
    return (
      own(this.definitions, toBase64(name)) ??
      own(this.definitions, toBase64(own(this.aliases, name) ?? name))
    );
  }

  private validatorFor(node: object): ValidateFunction | null {
    const cached = this.validators.get(node);
    if (cached) return cached;
    const counterpart = this.validation.counterpart(node);
    if (!counterpart) return null;
    const validate = this.ajv.compile(counterpart);
    this.validators.set(node, validate);
    return validate;
  }

  private deref(schema: Json): Json {
    let cur = schema;
    for (let i = 0; i < 32 && isObject(cur) && typeof cur.$ref === "string"; i++) {
      const ref: string = cur.$ref;
      if (ref.startsWith("#/definitions/"))
        cur = own(this.definitions, ref.slice("#/definitions/".length));
      else if (ref.startsWith("#/root/"))
        cur = own(this.meta.schema.root, ref.slice("#/root/".length));
      else return cur;
    }
    return cur;
  }

  /** The block types a field takes, by name (canonical), or null for "any". */
  private allowedTypes(field: Json, seen = new Set<Json>()): Set<string> {
    const out = new Set<string>();
    const visit = (node: Json) => {
      if (!isObject(node) || seen.has(node)) return;
      seen.add(node);
      if (typeof node.$ref === "string") {
        const ref: string = node.$ref;
        if (ref.startsWith("#/root/")) {
          const group = ref.slice("#/root/".length);
          for (const key of Object.keys(own(this.meta.manifest.blocks, group) ?? {})) {
            out.add(own(this.aliases, key) ?? key);
          }
          return;
        }
        if (ref === `#/definitions/${SECTION_REF_KEY}`) {
          for (const key of Object.keys(this.meta.manifest.blocks.sections ?? {})) {
            out.add(own(this.aliases, key) ?? key);
          }
          return;
        }
        const target = this.deref(node);
        const name = blockDefinitionName(target);
        if (name) out.add(own(this.aliases, name) ?? name);
        return;
      }
      for (const branch of node.anyOf ?? []) visit(branch);
      for (const branch of node.oneOf ?? []) visit(branch);
    };
    visit(field);
    return out;
  }

  /** Follow saved references to the block type they end at. */
  private underlyingType(
    name: string,
    chain: string[] = [],
  ): { type: string | null; cycle?: string[] } {
    if (chain.includes(name)) return { type: null, cycle: [...chain, name] };
    const canonical = this.canonicalType(name);
    if (canonical) return { type: canonical };
    const entry = own(this.saved.blocks, name);
    if (!entry || typeof entry.__resolveType !== "string") return { type: null };
    return this.underlyingType(entry.__resolveType, [...chain, name]);
  }

  /**
   * The saved blocks a reference to `name` walks, first to last (`last` is
   * typed by a block type: `{ __resolveType: "site/sections/Footer.tsx" }`),
   * or null when the walk loops or ends at a name that is nothing.
   */
  private referenceChain(name: string): string[] | null {
    const chain: string[] = [];
    let cur = name;
    while (this.canonicalType(cur) === null) {
      const entry = own(this.saved.blocks, cur);
      if (chain.includes(cur) || !entry || typeof entry.__resolveType !== "string") return null;
      chain.push(cur);
      cur = entry.__resolveType;
    }
    return chain.length > 0 ? chain : null;
  }

  /**
   * The props a reference to `chain[0]` resolves with, the way the resolver
   * merges them (mergeReference, hop by hop): the last block's props, each
   * nearer block's over them, `overrides` on top, and the last block's type.
   */
  private mergedChain(chain: string[], overrides: Record<string, Json>): Record<string, Json> {
    const merged: Record<string, Json> = {};
    for (const name of [...chain].reverse()) Object.assign(merged, this.saved.blocks[name]);
    Object.assign(merged, overrides);
    merged.__resolveType = this.saved.blocks[chain[chain.length - 1]].__resolveType;
    return merged;
  }

  /**
   * A saved block typed as another saved block (`Footer-Island` =
   * `{ "__resolveType": "Footer", "revealOnScroll": true }`) renders: the
   * resolver follows the chain and merges each hop's props. Studio's editor
   * doesn't: it follows one hop, looks up the form of the type it finds there
   * (`Footer`, a saved block's name, has none) and shows an empty form, so
   * the block can't be edited. A bare alias (`{ "__resolveType": "Footer" }`)
   * is the same. Reported on the block itself, once, not at each reference
   * to it: retyping the block fixes them all.
   *
   * A *reference* (a bare `{ "__resolveType": "Footer" }` in a page's
   * sections, a variant, a lazy block or a prop) is fine: Studio follows its
   * one hop to `Footer`, typed by its section, and edits that. See
   * referenceOverrides for a reference that carries props of its own.
   */
  private savedBlockChain(name: string, entry: Record<string, Json>): string | null {
    const chain = this.referenceChain(entry.__resolveType);
    if (chain === null) return null; // a cycle or a missing name: checkBlock reports it
    const parent = chain[0];
    const type = String(this.saved.blocks[chain[chain.length - 1]].__resolveType);
    const inherited = this.inheritedProps(chain, entry);
    const copy = inherited
      ? ` and copy in the props it inherits from "${parent}" (${inherited})`
      : "";
    return (
      `saved block "${name}" is typed as another saved block (${[name, ...chain, type].join(" → ")}): ` +
      `it renders, but Studio's editor follows one hop, finds no form for "${parent}" and shows an empty one. ` +
      `Set its __resolveType to "${type}"${copy}`
    );
  }

  /**
   * The props a block that sets `own` gets from the chain it is typed by
   * (`chain[0]` onward), listed for a message: up to 12, then "and N more".
   */
  private inheritedProps(chain: string[], own: Record<string, Json>): string {
    const keys = Object.keys(this.mergedChain(chain, {})).filter(
      (key) => key !== "__resolveType" && !Object.hasOwn(own, key),
    );
    const more = keys.length > 12 ? ` and ${keys.length - 12} more` : "";
    return keys.slice(0, 12).join(", ") + more;
  }

  /**
   * A reference that carries props of its own (a page section
   * `{ "__resolveType": "Footer", "hasFixedNewsletter": true }`) renders with
   * them merged over the saved block's (shallowly: `"seo": {}` replaces the
   * saved `seo`). Studio's editor shows and edits the saved block itself: it
   * ignores these props, saves every edit to the shared block (changing every
   * page that uses it) and drops them on detach. Only a bare reference, or
   * the block inlined (typed by its section, with the props copied in), is
   * editable there.
   */
  private referenceOverrides(block: Record<string, Json>, overrides: string[]): string {
    const name: string = block.__resolveType;
    const chain = this.referenceChain(name);
    const type = chain ? String(this.saved.blocks[chain[chain.length - 1]].__resolveType) : null;
    const inherited = chain ? this.inheritedProps(chain, block) : "";
    const copy = inherited
      ? ` and copy in the props of "${name}" it doesn't set (${inherited})`
      : "";
    const instead = type ? `, or inline it: set its __resolveType to "${type}"${copy}` : "";
    return (
      `reference to saved block "${name}" carries its own props (${overrides.join(", ")}): ` +
      `they apply when the page renders, but Studio's editor shows and edits "${name}" itself, ` +
      `ignores them and saves edits to "${name}" for every use. ` +
      `Make it a bare reference ({ "__resolveType": "${name}" })${instead}`
    );
  }

  /**
   * Why Studio's editor can't open a reference to the saved block `name`, if
   * it can't: Studio (isSavedBlockResolveType) reads a name ending in "." and
   * letters or digits ("Promo 2.0") as a module path, and never treats
   * "__proto__" or "constructor" as a saved block. It then finds no form for
   * the name and shows an empty one; the page still renders.
   */
  private unopenableName(name: string): string | null {
    const ending = /\.\w+$/.exec(name)?.[0];
    const reason = ending
      ? `its name ends in "${ending}", so Studio's editor reads it as a module path`
      : name === "__proto__" || name === "constructor"
        ? `Studio's editor never reads "${name}" as a saved block's name`
        : null;
    if (reason === null) return null;
    return (
      `reference to saved block "${name}" can't be edited in Studio: ${reason}, ` +
      `finds no form for it and shows an empty one. Rename the saved block` +
      (ending ? ` (no "." followed by letters or digits at the end)` : "") +
      ` and update its references`
    );
  }

  /**
   * Whether `name` is the built-in itself here: the block map didn't define
   * the same key (which replaces the built-in, schema included).
   */
  private isOwnBuiltIn(name: string): boolean {
    return isBuiltIn(name) && this.siteNamespaceOf(name) === undefined;
  }

  /** The namespace of the block map's own entry named `name`, if it has one. */
  private siteNamespaceOf(name: string): string | undefined {
    for (const entries of Object.values(this.meta.manifest?.blocks ?? {})) {
      const entry = own(entries, name) as { namespace?: unknown } | undefined;
      if (entry && entry.namespace !== "deco") return String(entry.namespace ?? "site");
    }
    return undefined;
  }

  /**
   * The names in the saved block `name` (the tests of `experiments`, the
   * campaigns of `campaigns`), or null when there is no such block of `type`.
   */
  private savedNames(name: string, type: string): Set<string> | null {
    const entry = own(this.saved.blocks, name);
    if (!isBlock(entry) || this.canonicalType(entry.__resolveType) !== type) return null;
    return new Set(Object.keys(entry).filter((key) => key !== "__resolveType"));
  }

  /**
   * The inputs a built-in `rule` (`experiment`, `campaign`) gets: the block's own,
   * inline or over the saved block it names (whose inputs it may override).
   * Undefined for any other block, or when the block map replaces the built-in.
   */
  private ruleInputs(block: Json, rule: string): Record<string, Json> | undefined {
    if (!isBlock(block) || !this.isOwnBuiltIn(rule)) return undefined;
    if (this.canonicalType(block.__resolveType) !== null) {
      return this.canonicalType(block.__resolveType) === rule ? block : undefined;
    }
    const saved = own(this.saved.blocks, block.__resolveType);
    if (!isBlock(saved) || this.canonicalType(saved.__resolveType) !== rule) return undefined;
    return { ...saved, ...block };
  }

  /** Whether `type` is the built-in `calendar` (not one the block map replaces). */
  private isCalendar(type: unknown): boolean {
    return this.canonicalType(type as string) === CALENDAR_TYPE && this.isOwnBuiltIn(CALENDAR_TYPE);
  }

  /**
   * A `calendar` block wherever it is (the saved block `campaigns`, another
   * saved block, or inline in a section's props): its props, then the dates
   * of every campaign in it, whose own messages replace the generic
   * date-time format error at the same path.
   */
  private checkCalendar(ctx: Context, block: Record<string, Json>, path: string): void {
    const before = ctx.problems.length;
    this.checkProps(ctx, block, path, true);
    const found = ctx.problems.splice(before);
    const dates = this.checkCampaignWindows(ctx, block, path);
    ctx.problems.push(
      ...found.filter((p) => !(dates.has(p.path) && p.message.endsWith("isn't a valid date-time"))),
    );
  }

  /**
   * Each campaign of a `calendar` block with a bound the runtime can't read
   * (a date without a time, a date-time without an offset, or one not written
   * as ISO 8601: `campaignTime`), which is an error since that campaign never
   * runs, or whose end isn't after its start. Returns the paths of the dates
   * reported here, whose generic format error says less and is dropped.
   */
  private checkCampaignWindows(
    ctx: Context,
    entry: Record<string, Json>,
    path: string,
  ): Set<string> {
    const reported = new Set<string>();
    for (const key of Object.keys(entry).sort()) {
      if (key === "__resolveType") continue;
      const window = entry[key];
      if (!isObject(window)) continue;
      const { start, end } = window;
      const at = (bound: string) =>
        joinPath(path, `/${key.replace(/~/g, "~0").replace(/\//g, "~1")}/${bound}`);
      for (const [bound, value] of [
        ["start", start],
        ["end", end],
      ] as const) {
        const problem = unreadableBound(key, bound, value);
        if (problem === null) continue;
        reported.add(at(bound));
        this.report(ctx, at(bound), problem);
      }
      if (typeof start !== "string" || typeof end !== "string") continue;
      const from = campaignTime(start);
      const until = campaignTime(end);
      if (typeof from !== "number" || typeof until !== "number" || until > from) continue;
      this.report(
        ctx,
        at("end"),
        `the campaign "${key}" ends before it starts, so it never runs: set an end after the start`,
        "warning",
      );
    }
    return reported;
  }

  private report(
    ctx: Context,
    path: string,
    message: string,
    severity: Problem["severity"] = "error",
  ) {
    ctx.problems.push({ file: ctx.file, path, message, severity });
  }

  /** Does a block of type `type` fit `field`? Returns why not, or null. */
  private fitProblem(type: string, field: Json | null): string | null {
    if (field === null) return null;
    if (type === "multivariate") return null; // any field can have variants
    const resolved = this.deref(field);
    if (type === "lazy") {
      return isLazyShape(resolved) ? null : "a lazy block only fits a Lazy<T> field";
    }
    if (isLazyShape(resolved)) return "this field is Lazy<T>: wrap the value in a lazy block";
    const allowed = this.allowedTypes(field);
    if (allowed.has(type)) return null;
    if (allowed.size === 0) return "this field takes a plain value";
    return "its function doesn't return this field's type";
  }

  /** Check one value that sits in `field` (null: anywhere, as a whole saved block). */
  private checkValue(ctx: Context, value: Json, path: string, field: Json | null) {
    if (isBlock(value)) {
      this.checkBlock(ctx, value, path, field);
      return;
    }
    if (field === null) return;
    if (this.structuralProblem(ctx, value, path, field)) return;
    const validate = this.validatorFor(field);
    if (validate && !validate(value)) {
      for (const e of rewriteErrors(validate.errors, value, path))
        this.report(ctx, e.path, e.message);
    }
    // Nothing here says whether the field is optional, so a blank value asks for nothing.
    this.walkNested(ctx, value, path, field, { demanded: !isBlank(value) });
  }

  /**
   * A plain value in a field that only takes a structural block: `Lazy<T>`
   * needs a `lazy` block, in a list item or a union member as much as in a
   * field of its own. Reports it and returns true when the field is one
   * (nothing else to check then).
   */
  private structuralProblem(ctx: Context, value: Json, path: string, field: Json): boolean {
    const resolved = this.deref(field);
    if (isLazyShape(resolved)) {
      if (value !== undefined && value !== null) {
        this.report(ctx, path, "this field is Lazy<T>: wrap the value in a lazy block");
      }
      return true;
    }
    return false;
  }

  /**
   * Find the blocks nested in a plain value, with the field each one sits in,
   * and warn about its required fields that are there but empty. `demanded` is
   * false where an empty field is no mistake: in an optional object nobody
   * filled in, and in a union with several object forms (which one it is, is
   * unknown here).
   */
  private walkNested(
    ctx: Context,
    value: Json,
    path: string,
    field: Json,
    { depth = 0, demanded = true }: { depth?: number; demanded?: boolean } = {},
  ) {
    if (depth > 64 || value === null || typeof value !== "object") return;
    const schema = this.deref(field);
    if (!isObject(schema)) return;
    const branches: Json[] = [...(schema.anyOf ?? []), ...(schema.oneOf ?? [])];
    if (branches.length > 0) {
      const fitting = branches
        .map((b: Json) => this.deref(b))
        .filter(
          (b: Json) =>
            isObject(b) &&
            !blockDefinitionName(b) &&
            (Array.isArray(value) ? b.type === "array" : b.type === "object" || !!b.properties),
        );
      if (fitting.length > 0) {
        this.walkNested(ctx, value, path, fitting[0], {
          depth: depth + 1,
          demanded: demanded && fitting.length === 1,
        });
      }
      return;
    }
    if (Array.isArray(value)) {
      if (isObject(schema.items)) {
        value.forEach((item, i) => {
          if (isBlock(item)) this.checkBlock(ctx, item, `${path}[${i}]`, schema.items);
          else if (!this.structuralProblem(ctx, item, `${path}[${i}]`, schema.items)) {
            this.walkNested(ctx, item, `${path}[${i}]`, schema.items, {
              depth: depth + 1,
              demanded,
            });
          }
        });
      }
      return;
    }
    const props: Record<string, Json> = { ...(schema.properties ?? {}) };
    const required = new Set<string>(schema.required ?? []);
    for (const part of schema.allOf ?? []) {
      const resolved = this.deref(part);
      Object.assign(props, resolved?.properties ?? {});
      for (const key of resolved?.required ?? []) required.add(key);
    }
    for (const [key, child] of Object.entries(value)) {
      if (key === "__resolveType") continue;
      const childField =
        props[key] ??
        (isObject(schema.additionalProperties) ? schema.additionalProperties : undefined);
      if (!childField) continue;
      const childPath = joinPath(path, `/${key.replace(/~/g, "~0").replace(/\//g, "~1")}`);
      if (isBlock(child)) this.checkBlock(ctx, child, childPath, childField);
      else if (!this.structuralProblem(ctx, child, childPath, childField)) {
        const isRequired = required.has(key);
        if (demanded && isRequired) this.warnIfEmpty(ctx, child, childPath, childField);
        this.walkNested(ctx, child, childPath, childField, {
          depth: depth + 1,
          demanded: demanded && (isRequired || !isBlank(child)),
        });
      }
    }
  }

  /**
   * Warn about a required text that is there, so it passes the schema, but is
   * `""`. Only that: a required list or object is often empty on purpose, and
   * a space or a line break is real text between two pieces of rich text.
   */
  private warnIfEmpty(ctx: Context, value: Json, path: string, field: Json) {
    if (value !== "") return;
    const schema = this.deref(field);
    if (schema?.hide === "true" || schema?.enum?.includes("")) return;
    // Already an error (`@minLength`, a format): one line is enough.
    if (ctx.problems.some((p) => p.path === path && p.severity === "error")) return;
    this.report(ctx, path, "required, but empty", "warning");
  }

  /**
   * Check a block that sits in `field`, dispatching on its `__resolveType`.
   * `top`: it is a saved block itself, not a value in one.
   */
  checkBlock(
    ctx: Context,
    block: Record<string, Json>,
    path: string,
    field: Json | null,
    top = false,
  ) {
    const name: string = block.__resolveType;
    const type = this.canonicalType(name);

    if (type === null) {
      if (!Object.hasOwn(this.saved.blocks, name)) {
        this.report(
          ctx,
          path,
          name === OLD_DATE_RULE
            ? oldDateRuleProblem(block)
            : Object.hasOwn(FOLDED_BUILT_INS, name)
              ? `unknown block type "${name}": ${FOLDED_BUILT_INS[name]}`
              : missingName(name),
        );
        return;
      }
      // A reference to a saved block: check what it resolves to against the field.
      const { type: underlying, cycle } = this.underlyingType(name);
      if (cycle) {
        this.report(ctx, path, `references form a cycle: ${cycle.join(" → ")}`);
        return;
      }
      if (underlying === null) return; // the saved block reports its own problem
      const unopenable = top ? null : this.unopenableName(name);
      if (unopenable) this.report(ctx, path, unopenable);
      const fit = this.fitProblem(underlying, field);
      if (fit) {
        this.report(
          ctx,
          path,
          `saved block "${name}" (a "${underlying}") doesn't fit here: ${fit}`,
        );
        return;
      }
      // Overrides are merged over the saved arguments for this use, along the
      // whole chain of saved blocks (the resolver's mergeReference, per hop).
      const overrides = Object.keys(block).filter((k) => k !== "__resolveType");
      const chain = this.referenceChain(name);
      if (overrides.length > 0 && chain) {
        // A saved block typed this way is savedBlockChain's (run reports it).
        if (!top) this.report(ctx, path, this.referenceOverrides(block, overrides));
        const merged = this.mergedChain(chain, block);
        if (this.isCalendar(merged.__resolveType)) this.checkCalendar(ctx, merged, path);
        else this.checkProps(ctx, merged, path, true);
      }
      return;
    }

    const fit = this.fitProblem(type, field);
    if (fit) {
      this.report(
        ctx,
        path,
        type === "lazy" || fit.startsWith("this field is Lazy")
          ? fit
          : `"${type}" doesn't fit here: ${fit}`,
      );
      return;
    }

    if (this.isCalendar(name)) {
      this.checkCalendar(ctx, block, path);
      return;
    }
    switch (type) {
      case "multivariate":
        this.checkVariants(ctx, block, path, field);
        return;
      case "lazy": {
        this.checkProps(ctx, block, path, false);
        const inner = field === null ? null : (this.deref(field)?.properties?.value ?? null);
        if ("value" in block) this.checkValue(ctx, block.value, joinPath(path, "/value"), inner);
        return;
      }
      case EXPERIMENT_RULE: {
        this.checkProps(ctx, block, path, true);
        const name = this.ruleInputs(block, EXPERIMENT_RULE)?.name;
        if (
          typeof name === "string" &&
          !this.savedNames(EXPERIMENTS_BLOCK, SPLIT_TRAFFIC_TYPE)?.has(name)
        ) {
          this.report(
            ctx,
            joinPath(path, "/name"),
            `no test "${name}" in the saved block "${EXPERIMENTS_BLOCK}": this rule is always false`,
          );
        }
        return;
      }
      case CAMPAIGN_RULE: {
        this.checkProps(ctx, block, path, true);
        const inputs = this.ruleInputs(block, CAMPAIGN_RULE);
        const campaign = inputs?.name;
        if (inputs !== undefined && typeof campaign !== "string") {
          this.report(
            ctx,
            path,
            `this campaign rule names no campaign, so it is always false: name a campaign of the saved block "${CAMPAIGNS_BLOCK}" (name)`,
            "warning",
          );
        }
        if (
          typeof campaign === "string" &&
          !this.savedNames(CAMPAIGNS_BLOCK, CALENDAR_TYPE)?.has(campaign)
        ) {
          this.report(
            ctx,
            joinPath(path, "/name"),
            `no campaign "${campaign}" in the saved block "${CAMPAIGNS_BLOCK}": this rule is always false`,
          );
        }
        return;
      }
      default:
        this.checkProps(ctx, block, path, true);
    }
  }

  /** Ajv over one block's own props, then the walk into the blocks nested in them. */
  private checkProps(ctx: Context, block: Record<string, Json>, path: string, nested: boolean) {
    const def = this.definitionOf(block.__resolveType);
    if (!def) return;
    const validate = this.validatorFor(def);
    if (validate && !validate(block)) {
      for (const e of rewriteErrors(validate.errors, block, path))
        this.report(ctx, e.path, e.message);
    }
    if (nested) this.walkNested(ctx, block, path, def);
  }

  private checkVariants(
    ctx: Context,
    block: Record<string, Json>,
    path: string,
    field: Json | null,
  ) {
    const name: string = block.__resolveType;
    const def = this.definitionOf(name);
    // The block's own shape (a variants list, an experiment id), not its values.
    if (def) {
      const validate = this.validatorFor(def);
      if (validate && !validate(block)) {
        for (const e of rewriteErrors(validate.errors, block, path)) {
          // Rules and values are checked below, each against its own field.
          const variantPart = /(^|\.)variants\[\d+\]\.(rule|value)\b/.test(e.path);
          const variantUnion =
            /(^|\.)variants\[\d+\]$/.test(e.path) && e.message === "doesn't match any allowed form";
          if (!variantPart && !variantUnion) this.report(ctx, e.path, e.message);
        }
      }
    }
    if (!Array.isArray(block.variants)) return;
    const plainValues = storesPlainVariants(name);
    // The field the variants stand in for; a saved multivariate block on its
    // own takes its type's value form (under `multivariate`, a lazy block's).
    let valueField: Json | null = field;
    if (valueField === null) {
      const declared = def?.properties?.variants?.items?.properties?.value ?? null;
      const resolved = declared === null ? null : this.deref(declared);
      valueField = !plainValues && isLazyShape(resolved) ? resolved.properties.value : declared;
    }
    const rule = { $ref: "#/root/matchers" };
    let alwaysAt = -1;
    block.variants.forEach((variant: Json, i: number) => {
      const at = joinPath(path, `/variants/${i}`);
      if (!isObject(variant)) return;
      if (alwaysAt >= 0) {
        this.report(
          ctx,
          at,
          `can never be picked: variants[${alwaysAt}] has an always rule`,
          "warning",
        );
      }
      if ("rule" in variant) {
        if (isBlock(variant.rule)) {
          this.checkBlock(ctx, variant.rule, joinPath(at, "/rule"), rule);
          if (alwaysAt < 0 && this.underlyingType(variant.rule.__resolveType).type === "always") {
            alwaysAt = i;
          }
        } else {
          this.report(
            ctx,
            joinPath(at, "/rule"),
            "a rule must be a block whose function returns a boolean",
          );
        }
      }
      if (!("value" in variant)) return;
      const valuePath = joinPath(at, "/value");
      if (plainValues) {
        this.checkValue(ctx, variant.value, valuePath, valueField);
      } else if (isBlock(variant.value) && variant.value.__resolveType === "lazy") {
        if ("value" in variant.value) {
          this.checkValue(ctx, variant.value.value, joinPath(valuePath, "/value"), valueField);
        }
      } else {
        this.report(ctx, valuePath, "a variant's value must be a lazy block");
      }
    });
  }

  /** Check every saved block, the names and the routes. */
  run(): Problem[] {
    const problems: Problem[] = [];
    const names = Object.keys(this.saved.blocks).sort();
    for (const name of names) {
      const ctx: Context = { file: `.deco/blocks/${this.saved.files[name]}`, problems };
      const entry = this.saved.blocks[name];

      // Names share one registry with block types (spec: saved-blocks › Names).
      if (own(this.aliases, name) !== undefined) {
        this.report(ctx, "", `saved block "${name}" has the name of an alias`);
      } else if (isBuiltIn(name)) {
        this.report(ctx, "", `saved block "${name}" has the name of a built-in block`);
      } else if (this.groupOf.has(name)) {
        this.report(ctx, "", `saved block "${name}" has the name of a block type`);
      }

      if (!isBlock(entry)) {
        this.report(ctx, "", "missing __resolveType: a saved block names the function it calls");
        continue;
      }
      if (name === SETTINGS_BLOCK && entry.__resolveType !== SETTINGS_TYPE) {
        this.report(
          ctx,
          "",
          `"${SETTINGS_BLOCK}" is the name of the CMS settings block (type "${SETTINGS_TYPE}"); ` +
            "this one is ignored as settings, so rename it",
          "warning",
        );
      }
      if (
        name === EXPERIMENTS_BLOCK &&
        this.canonicalType(entry.__resolveType) !== SPLIT_TRAFFIC_TYPE
      ) {
        this.report(
          ctx,
          "",
          `"${EXPERIMENTS_BLOCK}" is the saved block every experiment rule reads, of type ` +
            `"${SPLIT_TRAFFIC_TYPE}"; with type "${entry.__resolveType}" every experiment rule is false`,
          "warning",
        );
      }
      if (
        name === EXPERIMENTS_BLOCK &&
        this.canonicalType(entry.__resolveType) === SPLIT_TRAFFIC_TYPE
      ) {
        // Before 8.x every name was its own test: say which ones now run within another.
        const has = (test: string) => test !== "__resolveType" && Object.hasOwn(entry, test);
        for (const test of Object.keys(entry)) {
          if (test === "__resolveType") continue;
          const parent = parentTest(test, has);
          if (parent === undefined) continue;
          this.report(
            ctx,
            test,
            `"${test}" is a test within "${parent}": it runs only for the visitors in "${parent}", ` +
              `and its percentage is a share of them; if the two are separate tests, rename it so ` +
              `it doesn't start with "${parent}/"`,
            "warning",
          );
        }
      }
      if (name === CAMPAIGNS_BLOCK && this.isOwnBuiltIn(CALENDAR_TYPE)) {
        if (this.canonicalType(entry.__resolveType) !== CALENDAR_TYPE) {
          this.report(
            ctx,
            "",
            `"${CAMPAIGNS_BLOCK}" is the saved block every campaign rule reads, of type ` +
              `"${CALENDAR_TYPE}"; with type "${entry.__resolveType}" every campaign rule is false`,
            "warning",
          );
        }
      }
      if (
        name === SETTINGS_BLOCK &&
        entry.__resolveType === SETTINGS_TYPE &&
        Object.hasOwn(entry, "preview")
      ) {
        // Saved by an earlier version: Studio now keeps where the site previews.
        const before = problems.length;
        this.checkBlock(ctx, entry, "", null);
        const found = problems.splice(before);
        problems.push(
          ...found.filter((p) => p.path !== "preview" && !p.path.startsWith("preview.")),
        );
        this.report(ctx, "preview", PREVIEW_FIELD_GONE, "warning");
        continue;
      }
      // A v7 redirect block left over: redirectBlockProblems says to fold it into
      // Redirects. With no alias its type is unknown here, which isn't an error.
      if (V7_REDIRECT_TYPES.has(entry.__resolveType) && !this.canonicalType(entry.__resolveType)) {
        continue;
      }
      if (
        this.canonicalType(entry.__resolveType) === null &&
        Object.hasOwn(this.saved.blocks, entry.__resolveType)
      ) {
        const chained = this.savedBlockChain(name, entry);
        if (chained) this.report(ctx, "", chained);
      }
      this.checkBlock(ctx, entry, "", null, true);
    }
    problems.push(...this.builtInOverrides());
    problems.push(...this.routeProblems());
    problems.push(...this.redirectBlockProblems());
    return problems;
  }

  /**
   * Routing reads its redirects from one block: the first `redirects`-typed
   * one in code-unit name order (see /next/routing). A per-rule `redirect`
   * block still resolves but is never routed, and a second `redirects`
   * block is ignored: both are warnings. So is a block under one of v7's
   * redirect types, which v8 doesn't route: its rules belong in Redirects.
   */
  private redirectBlockProblems(): Problem[] {
    const problems: Problem[] = [];
    let routed: string | null = null;
    const names = Object.keys(this.saved.blocks).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    for (const name of names) {
      const entry = this.saved.blocks[name];
      if (!isBlock(entry)) continue;
      const file = `.deco/blocks/${this.saved.files[name]}`;
      if (V7_REDIRECT_TYPES.has(entry.__resolveType)) {
        problems.push({
          file,
          path: "",
          severity: "warning",
          message:
            `v7 redirect block (type ${entry.__resolveType}) isn't routed: v8 routes only a block ` +
            `typed "${REDIRECTS_TYPE}". Fold its rules into the "${REDIRECTS_BLOCK}" block ` +
            `(type "${REDIRECTS_TYPE}"; v7's type permanent is permanent: true) and delete it`,
        });
        continue;
      }
      const { type } = this.underlyingType(entry.__resolveType);
      if (type !== REDIRECT_TYPE && type !== REDIRECTS_TYPE) continue;
      if (type === REDIRECT_TYPE) {
        problems.push({
          file,
          path: "",
          severity: "warning",
          message: "not routed; move it into the redirects block",
        });
      } else if (routed === null) {
        routed = name;
      } else {
        problems.push({
          file,
          path: "",
          severity: "warning",
          message: `another redirects block, "${routed}", is the one routed; this one is ignored. Move its rules there`,
        });
      }
    }
    return problems;
  }

  /**
   * A block map entry named after a built-in replaces it, schema included.
   * Often deliberate (a site's own `page` with fields of its own), so a
   * warning that says what relies on the built-in, never an error.
   */
  private builtInOverrides(): Problem[] {
    const problems: Problem[] = [];
    for (const name of BUILT_IN_BLOCKS) {
      if (this.siteNamespaceOf(name) === undefined) continue;
      problems.push({
        file: ".deco/schema.gen.json",
        path: name,
        severity: "warning",
        message:
          `the block map has its own "${name}", in place of the built-in: ` +
          `${BUILT_IN_USES[name] ?? "Studio relies on it"}. If that's intended, keep the ` +
          "built-in's fields; to use the built-in again, rename yours",
      });
    }
    return problems;
  }

  private routeProblems(): Problem[] {
    type RouteEntry = { name: string; path: string };
    const routes: RouteEntry[] = [];
    const redirects: RouteEntry[] = [];
    for (const name of Object.keys(this.saved.blocks).sort()) {
      const entry = this.saved.blocks[name];
      if (!isBlock(entry)) continue;
      const { type } = this.underlyingType(entry.__resolveType);
      if (type === null) continue;
      const group = this.groupOf.get(type);
      if (group === "redirects") {
        const legacy = isObject(entry.redirect) ? entry.redirect.from : undefined;
        const from = typeof entry.from === "string" ? entry.from : legacy;
        if (typeof from === "string") redirects.push({ name, path: from });
      } else if (group === "pages" && typeof entry.path === "string") {
        routes.push({ name, path: entry.path });
      }
    }
    const problems: Problem[] = [];
    for (const [entries, what] of [
      [routes, "path"],
      [redirects, "from"],
    ] as const) {
      for (const { entry, other } of findRouteConflicts(entries)) {
        problems.push({
          file: `.deco/blocks/${this.saved.files[entry.name]}`,
          path: what,
          severity: "error",
          message:
            entry.path === other.path
              ? `"${entry.path}" is also the ${what} of "${other.name}"`
              : `"${entry.path}" matches the same URLs as "${other.path}" in "${other.name}"`,
        });
      }
    }
    return problems;
  }
}

/** Check saved blocks against a schema. Pure: no filesystem. */
export function checkContent(meta: DecoMeta, saved: SavedBlocks): Problem[] {
  const problems: Problem[] = saved.diagnostics.map((d) => ({
    file: `.deco/blocks/${d.file}`,
    path: "",
    message: d.message,
    severity: d.severity,
  }));
  problems.push(...new Checker(meta, saved).run());
  const seen = new Set<string>();
  return problems.filter((p) => {
    const key = `${p.file}\0${p.path}\0${p.message}\0${p.severity}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/**
 * Print problems grouped per file, the format the docs show. With colour, the
 * same text plus escapes: file bold, path dim, an error's message red and the
 * word `warning` yellow.
 */
export function formatProblems(problems: Problem[], color = false): string {
  const c = paint(color);
  const byFile = new Map<string, Problem[]>();
  for (const p of problems) {
    const list = byFile.get(p.file) ?? [];
    list.push(p);
    byFile.set(p.file, list);
  }
  const lines: string[] = [];
  for (const file of [...byFile.keys()].sort()) {
    lines.push(c.bold(file));
    for (const p of byFile.get(file)!) {
      const warning = p.severity === "warning";
      const prefix = warning ? `${c.yellow("warning")}: ` : "";
      const message = warning ? p.message : c.red(p.message);
      lines.push(`  ${prefix}${p.path ? `${c.dim(p.path)}: ` : ""}${message}`);
    }
  }
  return lines.join("\n");
}

export interface CheckOptions {
  root?: string;
  cwd?: string;
  reporter?: Reporter;
}

export function readSchemaFile(file: string): DecoMeta {
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch {
    throw new CliError(`no ${file}; run deco schema first`);
  }
  let meta: DecoMeta;
  try {
    meta = JSON.parse(text) as DecoMeta;
  } catch (error) {
    throw new CliError(`${file}: invalid JSON: ${(error as Error).message}`);
  }
  assertBlocksMajor(meta, file);
  return meta;
}

/**
 * A schema must declare `"blocksMajor": 8`: the site editor treats a site as
 * v8 only on that field, so a schema without it would edit as a v7 site.
 */
export function assertBlocksMajor(meta: unknown, file: string): void {
  const found =
    typeof meta === "object" && meta !== null && !Array.isArray(meta)
      ? (meta as { blocksMajor?: unknown }).blocksMajor
      : undefined;
  if (found === BLOCKS_MAJOR) return;
  const what =
    found === undefined
      ? 'has no top-level "blocksMajor"'
      : `has "blocksMajor": ${JSON.stringify(found)}`;
  throw new CliError(
    `${file} ${what}; expected "blocksMajor": ${BLOCKS_MAJOR}. ` +
      "It was written by an older or different deco schema: run deco schema to regenerate it, then commit it.",
  );
}

/** `deco check`. Returns the exit code: 0 when everything fits (warnings aside), 1 otherwise. */
export function check(options: CheckOptions = {}): number {
  const reporter = options.reporter ?? consoleReporter;
  const paths = decoPaths(findDecoRoot(options));
  const meta = readSchemaFile(paths.schema);
  return reportCheck(meta, readSavedBlocks(paths.blocks), reporter).exitCode;
}

export interface CheckReport {
  exitCode: number;
  count: number;
  errors: number;
  warnings: number;
  problems: Problem[];
}

/** Check saved blocks against the local schema and print the problems and a summary. */
export function reportCheck(meta: DecoMeta, saved: SavedBlocks, reporter: Reporter): CheckReport {
  const problems = checkContent(meta, saved);
  const errors = problems.filter((p) => p.severity === "error").length;
  const warnings = problems.length - errors;
  if (problems.length > 0) {
    const text = formatProblems(problems, reporter.color);
    if (errors > 0) reporter.error(text);
    else reporter.warn(text);
  }
  const count = Object.keys(saved.blocks).length;
  const summary = checkSummary(count, errors, warnings, reporter.color);
  if (errors > 0) reporter.error(summary);
  else reporter.info(summary);
  return { exitCode: errors > 0 ? 1 : 0, count, errors, warnings, problems };
}

/**
 * `39 saved blocks checked: 0 errors, 0 warnings`. With colour it leads with
 * a status mark, where the eye lands first (✓ green, ⚠ yellow, ✗ red), and
 * colours the counts that decide it.
 */
function checkSummary(count: number, errors: number, warnings: number, color = false): string {
  const c = paint(color);
  const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;
  const head = `${plural(count, "saved block")} checked: `;
  const errorText = plural(errors, "error");
  const warningText = plural(warnings, "warning");
  if (!color) return `${head}${errorText}, ${warningText}`;
  if (errors > 0) return `${c.red("✗")} ${head}${c.red(errorText)}, ${warningText}`;
  if (warnings > 0) return `${c.yellow("⚠")} ${head}${errorText}, ${c.yellow(warningText)}`;
  return `${c.green("✓")} ${head}${c.green(`${errorText}, ${warningText}`)}`;
}
