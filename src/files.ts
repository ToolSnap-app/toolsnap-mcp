/**
 * GET /files/<key>: objects uploaded through POST /upload or upload_file.
 *
 * What is stored came from a caller, so it is handed over as a file and never
 * as a page of this site: only plain raster images are shown in the browser,
 * everything else is downloaded, and HTML and XML go out as plain text. The
 * tools are not affected: they read the object straight from the bucket, with
 * the content type it was uploaded with (resolveOwnFilesResponse).
 */

import { CORS_HEADERS } from "./http.js";

/** Shown in the browser. Anything not listed here is a download. */
const INLINE_TYPES = new Set(["image/jpeg", "image/jpg", "image/png", "image/webp", "image/gif"]);

/** Types a browser may turn into a document or a script: sent as plain text. */
const MARKUP_TYPE = /(html|xml|svg|javascript|ecmascript)/;

export function storedFileHeaders(storedType: string | undefined): Record<string, string> {
  const type = (storedType ?? "").split(";")[0].trim().toLowerCase() || "application/octet-stream";
  return {
    ...CORS_HEADERS,
    "Content-Type": MARKUP_TYPE.test(type) ? "text/plain; charset=utf-8" : type,
    "Content-Disposition": INLINE_TYPES.has(type) ? "inline" : "attachment",
    "Content-Security-Policy": "default-src 'none'; sandbox",
    "X-Content-Type-Options": "nosniff",
  };
}

export function serveStoredFile(obj: Pick<R2ObjectBody, "body" | "httpMetadata">): Response {
  return new Response(obj.body, { status: 200, headers: storedFileHeaders(obj.httpMetadata?.contentType) });
}
