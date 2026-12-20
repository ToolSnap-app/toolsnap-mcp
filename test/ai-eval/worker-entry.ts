// Entry for `wrangler dev` in the local evaluation only. src/index.ts exports
// plain constants (FREE_UPLOAD_MAX_BYTES and others, since #75) that current
// workerd rejects as entrypoints in local dev; re-exporting only the handler
// sidesteps that without touching the Worker. Production is unaffected.
export { default } from "../../src/index.js";
