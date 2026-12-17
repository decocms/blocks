#!/usr/bin/env node
// `deco-redirects-kv`: writes the published Redirects block to KV (src/redirectsKv/cli.ts).
const { main } = await import(new URL("../dist/redirectsKv/cli.js", import.meta.url).href);
process.exitCode = await main(process.argv.slice(2), process.env);
