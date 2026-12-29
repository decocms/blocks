/**
 * The Studio channel's bootstrap (protocol: `src/protocol/channel.ts`,
 * exported for Studio from `@decocms/blocks/protocol`): a tiny inline script every page
 * carries, production included, so code that belongs to Studio's site editor
 * (the section wireframe, the HTML swap after a save) ships with Studio and
 * runs inside the page only when Studio frames it. It is the only way Studio
 * runs code in the page: the bridge evaluates no script Studio sends.
 *
 * Two rules, and the second never follows from the first:
 *
 * - Who may connect: a parent at one of the Studio origins (`studioOrigins`,
 *   each one exact: no wildcard, no prefix), or an MCP app in deco.chat's
 *   sandbox (`MCP_APP_SANDBOX_ORIGIN`, `./sandbox.ts`), where the editor runs at
 *   an origin that changes.
 * - Whose code runs: a module's URL must be on one of the Studio origins,
 *   whoever asks (and never a `blob:` URL). Anyone's MCP app runs in that
 *   sandbox, so it may ask for Studio's modules and talk to them, never bring
 *   its own. Studio's origin also serves files its users upload, so an app may
 *   name only what is under `/studio-modules/` (`STUDIO_MODULES_PATH`).
 *
 * Framed (`window.parent !== window`), it posts `{ type: "deco:ready" }` with
 * each Studio origin as the `targetOrigin`, so the browser delivers it only to
 * a parent at one of them, and to no other. Where the browser names the
 * parent's origin (`location.ancestorOrigins`), the page posts only to that
 * one, when it may connect; where it doesn't, a parent in the sandbox is known
 * by `document.referrer`. It imports each module named in
 * `{ type: "deco:load", url }` once, when the message comes from the parent
 * window; the module talks to that parent's origin alone. Not framed, or with
 * no valid Studio origin, it does nothing (and a parent of another origin never
 * gets the `deco:ready`, nor a message it sends an answer).
 *
 * An inline script, like `StudioBridge`: it listens before React hydrates, and
 * renders from a Next.js Server Component. Studio's origins travel in a
 * `data-*` attribute; the script itself is static. The binding owns the list
 * (its option, its environment override, Studio's production and staging
 * origins and deco Editor's by default) and adds the same origins to the page's CSP
 * `script-src` (the modules) and `frame-ancestors`; `@decocms/blocks` reads no
 * environment. The inline script itself needs the site's CSP `nonce`.
 */
import { createElement, type ReactNode } from "react";
import { exactOrigins } from "./origins.ts";
import { MCP_APP_SANDBOX_ORIGIN, STUDIO_MODULES_PATH } from "./sandbox.ts";

export interface StudioChannelProps {
  /**
   * Studio's origins (`https://studio.decocms.com`), each compared exactly: the
   * only origins whose modules the page imports, and, with deco.chat's MCP app
   * sandbox, the only ones whose messages it accepts. The binding passes them; a
   * value that isn't an http(s) origin is dropped, and with none left the
   * channel is off, for the sandbox too.
   */
  studioOrigins: readonly string[];
  /** The CSP nonce for the inline script, when the site sends one. */
  nonce?: string;
}

const GLOBAL = "__decoStudioChannel";

/**
 * The browser side. Static. `import(h)` is the one dynamic import (a classic
 * script may `import()`); the module's default export gets the context.
 */
export const STUDIO_CHANNEL_SCRIPT = `(function(){
var s=document.currentScript,w=window,p=w.parent,t;
if(!s||p===w||w.${GLOBAL})return;
try{t=JSON.parse(s.getAttribute("data-studio-origins")||"[]")}catch(e){}
if(!Array.isArray(t)||!t.length)return;
w.${GLOBAL}=true;
var seen={},fns=[];
function ok(o){return t.indexOf(o)>=0||${MCP_APP_SANDBOX_ORIGIN}.test(o)}
function send(o,m){p.postMessage(m,o)}
w.addEventListener("message",function(e){
var d=e.data,o=e.origin;
if(!ok(o)||e.source!==p||!d||typeof d.type!=="string")return;
if(d.type!=="deco:load"){
if(d.type.indexOf("deco:")===0)return;
fns.slice().forEach(function(l){if(l.o===o)try{l.f(d)}catch(err){console.error("[deco] Studio module failed:",err)}});
return}
var h;
if(typeof d.url!=="string")return;
try{h=new URL(d.url)}catch(err){return}
if(t.indexOf(h.origin)<0||h.protocol==="blob:"||t.indexOf(o)<0&&!${STUDIO_MODULES_PATH}.test(h.pathname))return;
h=h.href;
if(seen[h])return;
seen[h]=1;
import(h).then(function(m){
if(typeof m.default!=="function")throw new TypeError("no default export");
return m.default({studioOrigin:o,url:h,send:function(x){send(o,x)},on:function(f){var l={o:o,f:f};fns.push(l);return function(){var i=fns.indexOf(l);if(i>=0)fns.splice(i,1)}}})
}).then(function(){send(o,{type:"deco:loaded",url:h})},function(err){
delete seen[h];
send(o,{type:"deco:load-error",url:h,message:String(err&&err.message||err)})})
});
var a=w.location.ancestorOrigins,r;
try{r=new URL(document.referrer).origin}catch(err){}
(a&&a.length?[a[0]]:t.concat(r)).forEach(function(o,i,l){if(ok(o)&&l.indexOf(o)===i)send(o,{type:"deco:ready"})});
})();`;

/**
 * The Studio channel's bootstrap. Render it once, in the root layout's
 * `<body>` (the bindings' documents do).
 */
export function StudioChannel({ studioOrigins, nonce }: StudioChannelProps): ReactNode {
  return createElement("script", {
    "data-deco-studio-channel": "",
    // Always rendered, even when off (`[]`), so the server's and the client's
    // trees match when only one side sees the binding's environment override.
    "data-studio-origins": JSON.stringify(exactOrigins(studioOrigins)),
    nonce,
    suppressHydrationWarning: true,
    dangerouslySetInnerHTML: { __html: STUDIO_CHANNEL_SCRIPT },
  });
}
