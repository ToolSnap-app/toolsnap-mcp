// Preloaded into the companion (node --import): reports every ES module the
// process loads, so a test can see whether the wallet code (and viem) ever
// came in. Inspects what was loaded, not what the code says.
import { register } from "node:module";
const hooks = `export async function load(url, context, next) { process.stderr.write("LOADED " + url + "\\n"); return next(url, context); }`;
register("data:text/javascript," + encodeURIComponent(hooks));
