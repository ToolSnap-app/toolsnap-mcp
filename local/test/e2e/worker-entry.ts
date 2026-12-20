// Test-only entry for `wrangler dev`: the Worker's default handler and
// nothing else. src/index.ts also exports plain constants, which the local
// workerd refuses as entrypoints ("Incorrect type for map entry").
export { default } from "../../../src/index.js";
