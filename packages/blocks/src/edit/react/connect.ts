/**
 * The core, as the React layer's static modules reach it: `EditHost` imports this lazily, only
 * once the page is framed, so a visitor's bundle carries none of it.
 */
export { connectEditor, getEditStore } from "../index.ts";
