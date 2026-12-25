import type { McpTool } from "../mcp/types.js";
import { safeFetch, httpStatusError, parseForwardHeaders, HEADERS_SCHEMA_PROPERTY, httpUrlArgError } from "./safe-fetch.js";
import { decodeEntities, scanHtml } from "./html-scan.js";
import { SPA_MARKERS } from "./fetch-extract.js";

const FETCH_TIMEOUT_MS = 10_000;

interface MetaResult {
  url: string;
  title: string | null;
  description: string | null;
  canonical: string | null;
  robots: string | null;
  author: string | null;
  keywords: string | null;
  og: Record<string, string>;
  twitter: Record<string, string>;
  jsonLd: unknown[] | null;
  charset: string | null;
  lang: string | null;
  httpEquiv: Record<string, string>;
  /** Only when a tag that should be unique is repeated: every value, in page order. */
  duplicates?: Record<string, string[]>;
}

/** What only the seo view uses, collected in the same pass. */
interface OnPage {
  /** Language code to the address declared for it. */
  hreflang: Map<string, string>;
  h1: string[];
  headings: Record<string, number>;
  words: number;
  images: number;
  imagesWithoutAlt: number;
  invalidJsonLd: number;
  /** Values of robots meta tags, the ones addressed to Googlebot included. */
  robots: string[];
}

/** Repeating these is a mistake: search engines pick one, or combine them (robots). */
const UNIQUE_TAGS = ["title", "description", "canonical", "robots"] as const;

/** Text inside these is the site's frame, not the page's content (same list as fetch_extract)... */
const FRAME_TAGS = new Set(["nav", "header", "footer", "aside"]);
/** ...but a <header> or <footer> inside one of these belongs to the content: it often holds the h1 and the intro. */
const CONTENT_TAGS = new Set(["main", "article"]);

function countWords(text: string): number {
  let n = 0;
  for (const token of decodeEntities(text).split(/\s+/)) if (/[\p{L}\p{N}]/u.test(token)) n++;
  return n;
}

const collapse = (s: string): string => s.replace(/\s+/g, " ").trim();

function readPage(html: string, resolvedUrl: string): { meta: MetaResult; page: OnPage } {
  const meta: MetaResult = {
    url: resolvedUrl,
    title: null,
    description: null,
    canonical: null,
    robots: null,
    author: null,
    keywords: null,
    og: {},
    twitter: {},
    jsonLd: null,
    charset: null,
    lang: null,
    httpEquiv: {},
  };
  const page: OnPage = { hreflang: new Map(), h1: [], headings: {}, words: 0, images: 0, imagesWithoutAlt: 0, invalidJsonLd: 0, robots: [] };
  const seen: Record<(typeof UNIQUE_TAGS)[number], string[]> = { title: [], description: [], canonical: [], robots: [] };
  const jsonLd: unknown[] = [];

  /** Open frame tags, outermost first: true when its text does not count as content. */
  const frames: boolean[] = [];
  /** How many of them are true. */
  let framed = 0;
  let contentDepth = 0;
  let frameWords = 0;
  /** Text of the h1 being read, or null outside one. */
  let h1: string | null = null;
  const closeH1 = (): void => {
    if (h1 !== null) page.h1.push(collapse(decodeEntities(h1)));
    h1 = null;
  };

  const readMeta = (attrs: Map<string, string>): void => {
    const content = attrs.get("content")?.trim();
    const httpEquiv = attrs.get("http-equiv")?.toLowerCase();
    const charset = attrs.get("charset") ?? (httpEquiv === "content-type" ? /charset=([^\s;]+)/i.exec(content ?? "")?.[1] : undefined);
    if (charset) {
      meta.charset = charset;
      return;
    }
    if (content === undefined) return;
    if (httpEquiv) meta.httpEquiv[httpEquiv] = content;
    // Both, not one or the other: <meta name="image" property="og:image"> is common.
    for (const name of new Set([attrs.get("name")?.trim().toLowerCase(), attrs.get("property")?.trim().toLowerCase()])) {
      if (!name) continue;
      if (name === "description") seen.description.push((meta.description = content));
      else if (name === "robots") seen.robots.push((meta.robots = content));
      else if (name === "googlebot") page.robots.push(`googlebot: ${content}`);
      else if (name === "author") meta.author = content;
      else if (name === "keywords") meta.keywords = content;
      else if (name.startsWith("og:")) meta.og[name.slice(3)] = content;
      else if (name.startsWith("twitter:")) meta.twitter[name.slice(8)] = content;
    }
  };

  scanHtml(html, {
    open(name, attrs) {
      if (name === "meta") readMeta(attrs);
      else if (name === "html") meta.lang ??= attrs.get("lang")?.trim() ?? null;
      else if (name === "link") {
        const rel = (attrs.get("rel") ?? "").toLowerCase().split(/\s+/);
        const href = attrs.get("href")?.trim();
        if (href !== undefined && rel.includes("canonical")) seen.canonical.push((meta.canonical = href));
        const hreflang = attrs.get("hreflang")?.trim();
        if (hreflang && href && rel.includes("alternate")) page.hreflang.set(hreflang, href);
      } else if (name === "img") {
        page.images++;
        const alt = attrs.get("alt");
        if (alt === undefined) page.imagesWithoutAlt++;
        else if (h1 !== null) h1 += ` ${alt} `;
      } else if (CONTENT_TAGS.has(name)) contentDepth++;
      else if (FRAME_TAGS.has(name)) {
        const isFrame = contentDepth === 0 || name === "nav" || name === "aside";
        frames.push(isFrame);
        if (isFrame) framed++;
      } else if (/^h[1-6]$/.test(name)) {
        closeH1();
        if (name === "h1") h1 = "";
        else page.headings[name] = (page.headings[name] ?? 0) + 1;
      }
    },
    close(name) {
      if (name === "h1") closeH1();
      else if (FRAME_TAGS.has(name)) {
        if (frames.pop()) framed--;
      } else if (CONTENT_TAGS.has(name) && contentDepth > 0) contentDepth--;
    },
    text(text) {
      if (h1 !== null) h1 += `${text} `;
      const n = countWords(text);
      if (framed > 0) frameWords += n;
      else page.words += n;
    },
    raw(name, attrs, content) {
      if (name === "title") {
        const title = decodeEntities(content.replace(/<[^>]*>/g, "").trim());
        meta.title ??= title;
        seen.title.push(title);
      } else if (name === "script" && /\bld\+json\b/i.test(attrs.get("type") ?? "")) {
        try {
          jsonLd.push(JSON.parse(content.trim()));
        } catch {
          page.invalidJsonLd++;
        }
      }
    },
  });
  closeH1();
  // A <nav> or <header> that never closes would hide the whole page.
  if (framed > 0) page.words += frameWords;

  if (jsonLd.length > 0) meta.jsonLd = jsonLd;
  page.robots.unshift(...seen.robots);
  for (const tag of UNIQUE_TAGS) if (seen[tag].length > 1) (meta.duplicates ??= {})[tag] = seen[tag];
  return { meta, page };
}

/** @type of each JSON-LD block and of the nodes of its @graph; nested nodes are left out. */
function jsonLdTypes(blocks: unknown[]): string[] {
  const types = new Set<string>();
  const add = (node: unknown): void => {
    if (!node || typeof node !== "object") return;
    const type = (node as Record<string, unknown>)["@type"];
    for (const t of Array.isArray(type) ? type : [type]) if (typeof t === "string") types.add(t);
  };
  for (const block of blocks.flat()) {
    add(block);
    const graph = (block as Record<string, unknown> | null)?.["@graph"];
    if (Array.isArray(graph)) graph.forEach(add);
  }
  return [...types].slice(0, 15);
}

/** Search engines add up every robots rule they find, so one noindex is enough. */
function isNoindex(rules: string[]): boolean {
  return rules
    .flatMap((r) => r.toLowerCase().replace(/:\s*/g, ":").split(/[\s,]+/))
    .some((rule) => /(^|:)noindex$/.test(rule) || rule === "none" || rule === "googlebot:none");
}

/** The seo view: one compact line per page, so that an audit can read dozens of them. */
function seoRecord(
  html: string,
  requestedUrl: string,
  response: { url: string; status: number; xRobotsTag: string | null; truncated: boolean }
): Record<string, unknown> {
  const { meta, page } = readPage(html, response.url);
  const title = meta.title === null ? null : collapse(meta.title);
  const description = meta.description === null ? null : collapse(meta.description);
  const robots = [...page.robots, ...(response.xRobotsTag ? [`x-robots-tag: ${response.xRobotsTag}`] : [])];

  const absolute = (u: string): string => {
    try {
      return new URL(u, response.url).href;
    } catch {
      return u;
    }
  };
  const requested = new URL(requestedUrl).href.replace(/#.*$/, "");
  const here = new URL(response.url);
  /** "self", a path on the same site, or the full address of another one. */
  const short = (u: string): string => {
    const target = absolute(u);
    if (target === here.href) return "self";
    return target.startsWith(`${here.origin}/`) ? target.slice(here.origin.length) : target;
  };
  // robots already lists every value of its tag.
  const { robots: _listed, ...duplicates } = meta.duplicates ?? {};
  const needsJs = page.words < 50 && SPA_MARKERS.some((re) => re.test(html));

  return {
    url: response.url,
    ...(requested !== new URL(response.url).href ? { redirected_from: requested } : {}),
    status: response.status,
    title,
    title_length: title === null ? 0 : [...title].length,
    description,
    description_length: description === null ? 0 : [...description].length,
    canonical: meta.canonical === null ? null : short(meta.canonical),
    indexable: !isNoindex([...page.robots, ...(response.xRobotsTag ? [response.xRobotsTag] : [])]),
    robots,
    lang: meta.lang,
    ...(page.hreflang.size ? { hreflang: Object.fromEntries([...page.hreflang].slice(0, 10).map(([lang, u]) => [lang, short(u)])) } : {}),
    ...(page.hreflang.size > 10 ? { hreflang_count: page.hreflang.size } : {}),
    og_missing: ["title", "description", "image", "url"].filter((k) => !meta.og[k]),
    twitter_card: meta.twitter.card ?? null,
    jsonld_types: jsonLdTypes(meta.jsonLd ?? []),
    ...(page.invalidJsonLd ? { jsonld_invalid: page.invalidJsonLd } : {}),
    h1: page.h1.slice(0, 5).map((t) => t.slice(0, 200)),
    ...(page.h1.length > 5 ? { h1_count: page.h1.length } : {}),
    headings: page.headings,
    words: page.words,
    images: page.images,
    images_without_alt: page.imagesWithoutAlt,
    ...(Object.keys(duplicates).length ? { duplicates } : {}),
    ...(needsJs ? { needs_js: true } : {}),
    ...(response.truncated ? { truncated: true } : {}),
  };
}

export const webpageMetadataTool: McpTool = {
  name: "fetch_metadata",
  description:
    "Free, read-only. Fetch a public http(s) URL and return its <head> metadata as JSON: final url, title, description, canonical, robots, author, keywords, lang, charset, og{}, twitter{}, httpEquiv{}, jsonLd[]; absent fields are null or {}, duplicates{} lists repeated tags. seo:true returns a compact on-page audit record instead: lengths, indexable, H1s, heading and word counts, images without alt, JSON-LD types. First 512 KB, 5 redirects, 10 s; private hosts and non-2xx error. No JavaScript. For body text use fetch_extract.",
  inputSchema: {
    type: "object",
    properties: {
      url: { type: "string", description: "Public http:// or https:// URL. Local and private hosts are rejected." },
      seo: { type: "boolean", description: "Compact SEO record instead." },
      headers: {
        ...HEADERS_SCHEMA_PROPERTY,
        description: "Headers to forward for pages behind login: Authorization, Cookie, X-API-Key only. Dropped if a redirect leaves the original host.",
      },
    },
    required: ["url"],
  },
  async run(args) {
    const url = args.url;
    if (typeof url !== "string" || (!url.startsWith("http://") && !url.startsWith("https://"))) {
      throw httpUrlArgError(url);
    }
    const forwardHeaders = parseForwardHeaders(args.headers);

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
    let response: Response;
    try {
      response = await safeFetch(
        url,
        {
          signal: controller.signal,
          headers: {
            "User-Agent": "toolsnap-mcp/1.0 (fetch_metadata; +https://toolsnap.app)",
            Accept: "text/html,application/xhtml+xml",
          },
        },
        { forwardHeaders }
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error(`Failed to fetch URL: ${msg}`);
    } finally {
      clearTimeout(timer);
    }

    if (!response.ok) {
      throw httpStatusError(response);
    }

    const seo = args.seo === true || args.seo === "true";
    const contentType = response.headers.get("content-type") ?? "";
    if (seo && contentType && !/html|xml/i.test(contentType)) {
      // A PDF or an image listed in a sitemap: "no title, no h1" would be a false finding.
      response.body?.cancel().catch(() => {});
      return JSON.stringify({ url: response.url || url, status: response.status, content_type: contentType, not_html: true });
    }

    // Only read up to 512 KB: metadata is in <head>, and few pages are longer.
    const reader = response.body?.getReader();
    if (!reader) throw new Error("No response body.");
    const chunks: Uint8Array[] = [];
    let total = 0;
    const LIMIT = 512 * 1024;
    while (true) {
      const { done, value } = await reader.read();
      if (done || !value) break;
      chunks.push(value);
      total += value.length;
      if (total >= LIMIT) { reader.cancel(); break; }
    }
    const bytes = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length; }
    const html = new TextDecoder("utf-8", { fatal: false }).decode(bytes);

    const finalUrl = response.url || url;
    if (seo) {
      return JSON.stringify(
        seoRecord(html, url, {
          url: finalUrl,
          status: response.status,
          xRobotsTag: response.headers.get("x-robots-tag"),
          truncated: total >= LIMIT,
        })
      );
    }
    return JSON.stringify(readPage(html, finalUrl).meta, null, 2);
  },
};
