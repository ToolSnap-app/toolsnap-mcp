/**
 * fetch_metadata (default and seo view) and sitemap_parse on markup that real
 * sites have and that they used to misread: descriptions with an apostrophe
 * were cut there, a repeated tag hid the others, and a CDATA sitemap (All in
 * One SEO on WordPress) came back empty without an error.
 *
 * fetch is stubbed: no network.
 * Run: npx tsx test/page-metadata.ts
 */
import { webpageMetadataTool } from "../src/tools/webpage-metadata.js";
import { sitemapParseTool } from "../src/tools/sitemap-parse.js";
import { pageLinksTool } from "../src/tools/page-links.js";
import { extractText } from "../src/tools/fetch-extract.js";

let failed = 0;
function eq(name: string, got: unknown, want: unknown): void {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (!ok) failed++;
  console.log(`  ${ok ? "✓" : "✗"}  ${name}${ok ? "" : `: got ${JSON.stringify(got)}, want ${JSON.stringify(want)}`}`);
}

const URL_ = "https://site.example/page";
function serve(body: string, headers: Record<string, string> = {}, redirectTo?: string): void {
  globalThis.fetch = (async (input: string) =>
    redirectTo && String(input) !== redirectTo
      ? new Response(null, { status: 301, headers: { location: redirectTo } })
      : Object.defineProperty(new Response(body, { headers: { "content-type": "text/html; charset=utf-8", ...headers } }), "url", {
          value: String(input),
        })) as typeof fetch;
}
async function meta(html: string, args: Record<string, unknown> = {}, headers?: Record<string, string>, redirectTo?: string): Promise<any> {
  serve(html, headers, redirectTo);
  return JSON.parse((await webpageMetadataTool.run({ url: URL_, ...args })) as string);
}
const seo = (html: string, headers?: Record<string, string>, redirectTo?: string): Promise<any> => meta(html, { seo: true }, headers, redirectTo);

console.log("── Default view ──");
{
  const m = await meta(`<!doctype html><html lang="en"><head>
    <title>Tom &amp; Jerry&#8217;s &ndash; caf&eacute;</title>
    <!-- <meta name="robots" content="noindex"> -->
    <script>var s = '<meta name="description" content="from a script">';</script>
    <meta name="description" content="Crop photos to Instagram's exact ratios">
    <meta content='He said "hi" > bye' name=author>
    <meta name="image" property="og:image" content="https://site.example/a.png">
    <meta property="og:title" content="It's here"><meta name="twitter:card" content="summary">
    <meta http-equiv="Content-Type" content="text/html; charset=utf-8">
    <link href="https://site.example/page" rel="canonical">
    <script type="application/ld+json">{"@type":"WebPage"}</script><script type="application/ld+json">{broken</script>
    </head><body><svg><title>icon</title></svg></body></html>`);
  eq("an apostrophe does not cut the description", m.description, "Crop photos to Instagram's exact ratios");
  eq("nor an Open Graph value", m.og.title, "It's here");
  eq("the title is the page's, decoded once", m.title, "Tom & Jerry’s – café");
  eq("> and double quotes inside a value", m.author, 'He said "hi" > bye');
  eq("name and property on the same tag", m.og.image, "https://site.example/a.png");
  eq("tags in comments and scripts are not read", m.robots, null);
  eq("charset, lang, canonical, twitter", [m.charset, m.lang, m.canonical, m.twitter.card], ["utf-8", "en", "https://site.example/page", "summary"]);
  eq("malformed JSON-LD is skipped", m.jsonLd, [{ "@type": "WebPage" }]);
  eq("no duplicates key when nothing repeats", "duplicates" in m, false);
}
{
  const m = await meta(`<meta name="description" content="The page"><meta name="description" content="The site"><meta name="robots" content="noindex"><meta name="robots" content="index, follow">`);
  eq("every value of a repeated tag is listed", m.duplicates, { description: ["The page", "The site"], robots: ["noindex", "index, follow"] });
  eq("the single field keeps the last one, as before", [m.description, m.robots], ["The site", "index, follow"]);
}

console.log("\n── seo view ──");
{
  const m = await seo(
    `<html lang="es"><head><title> Hola  mundo 🎸 </title><meta name="description" content="Una descripción">
     <link rel="canonical" href="/page"><link rel="alternate" hreflang="en" href="/en"><link rel="alternate" hreflang="es" href="/page">
     <meta property="og:title" content="x"><script type="application/ld+json">{"@graph":[{"@type":"WebPage","mainEntity":{"@type":"Question"}},{"@type":["Person","Artist"]}]}</script></head>
     <body><header><nav>uno dos tres</nav></header><main><header><h1>El <b>título</b></h1></header><h2>A</h2><h2>B</h2>
     <p>cuatro palabras de texto&nbsp;| -</p><img src=a alt=""><img src=b></main><footer>pie de página</footer>
     <noscript><img src="https://pixel.example/tr"></noscript></body></html>`
  );
  eq("collapsed title and its length in characters", [m.title, m.title_length], ["Hola mundo 🎸", 12]);
  eq("description length", m.description_length, 15);
  eq("relative canonical to itself", m.canonical, "self");
  eq("h1 inside a <header>", m.h1, ["El título"]);
  eq("heading counts", m.headings, { h2: 2 });
  eq("words: content only, header of <main> included, symbols not", m.words, 8);
  eq("images without alt: empty alt is fine, noscript pixels are not images", [m.images, m.images_without_alt], [2, 1]);
  eq("JSON-LD types, @graph included, nested nodes not", m.jsonld_types, ["WebPage", "Person", "Artist"]);
  eq("Open Graph tags missing", m.og_missing, ["description", "image", "url"]);
  eq("hreflang: where each language points", m.hreflang, { en: "/en", es: "self" });
  eq("indexable, and nothing flagged that is not there", [m.indexable, "duplicates" in m, "needs_js" in m, "truncated" in m, "redirected_from" in m], [true, false, false, false, false]);
}
eq("one noindex among several robots tags wins", (await seo(`<meta name="robots" content="noindex"><meta name="robots" content="index">`)).indexable, false);
{
  const m = await seo(`<meta name="robots" content="noindex"><meta name="robots" content="index"><meta name="description" content="a"><meta name="description" content="b">`);
  eq("repeated tags: robots are already listed in full", [m.robots, m.duplicates], [["noindex", "index"], { description: ["a", "b"] }]);
}
eq("X-Robots-Tag counts", (await seo("<title>x</title>", { "x-robots-tag": "googlebot: noindex" })).indexable, false);
eq("max-image-preview:none is not none", (await seo(`<meta name="robots" content="index, max-image-preview: none">`)).indexable, true);
eq("no h1 gives an empty list", (await seo("<body><h2>x</h2></body>")).h1, []);
eq("an h1 with only a logo uses its alt", (await seo(`<h1><img src=l alt="Acme"></h1>`)).h1, ["Acme"]);
eq("canonical to another page: its path", (await seo(`<link rel="canonical" href="https://site.example/other">`)).canonical, "/other");
eq("canonical to another site: the full address", (await seo(`<link rel="canonical" href="https://other.example/page">`)).canonical, "https://other.example/page");
eq("needs_js on an empty app shell", (await seo(`<body><div id="root"></div></body>`)).needs_js, true);
eq("a <nav> that never closes does not hide the text", (await seo("<body><nav>a b<p>c d</body>")).words, 4);
{
  const m = await seo("<title>x</title>", {}, "https://site.example/new");
  eq("redirect reported", [m.url, m.redirected_from], ["https://site.example/new", URL_]);
  const pdf = await seo("%PDF-1.7", { "content-type": "application/pdf" });
  eq("a PDF is not a page without a title", pdf, { url: URL_, status: 200, content_type: "application/pdf", not_html: true });
  const big = await seo(`<title>x</title>${"<p>word</p>".repeat(60_000)}`);
  eq("a page over the read limit says so", big.truncated, true);
}

console.log("\n── Hostile markup stays linear ──");
for (const [name, html] of Object.entries({
  "unclosed <svg>": "<svg>".repeat(100_000),
  "unclosed quotes": `<meta content="`.repeat(34_000) + "'",
  "unclosed comments": "<!-".repeat(100_000) + "<!--".repeat(50_000),
  "loose <": "< ".repeat(250_000),
  "nested <header>": `<main>${"<header>a".repeat(56_000)}`,
  "long run of spaces": `<meta name${" ".repeat(500_000)}>`,
})) {
  const t0 = performance.now();
  await seo(html);
  const ms = performance.now() - t0;
  eq(`${name}: under 1 s`, ms < 1000, true);
}

console.log("\n── sitemap_parse ──");
async function sitemap(xml: string, args: Record<string, unknown> = {}): Promise<any> {
  serve(xml);
  return JSON.parse((await sitemapParseTool.run({ url: "https://site.example/sitemap.xml", ...args })) as string);
}
{
  const index = await sitemap(`<sitemapindex><sitemap>\n<loc><![CDATA[https://site.example/page-sitemap.xml]]></loc></sitemap></sitemapindex>`);
  eq("CDATA in a sitemap index", index.sitemaps, ["https://site.example/page-sitemap.xml"]);
  const xml = `<urlset><url><loc> <![CDATA[https://site.example/a?x=1&y=2]]> </loc><lastmod><![CDATA[2026-11-14]]></lastmod>
    <image:image><image:loc><![CDATA[https://site.example/i.png]]></image:loc></image:image></url>
    <url><loc>https://site.example/b?x=1&amp;y=2</loc></url></urlset>`;
  const set = await sitemap(xml);
  eq("CDATA in a urlset", [set.urls[0].loc, set.urls[0].lastmod, set.urls[0].images[0].loc], ["https://site.example/a?x=1&y=2", "2026-11-14", "https://site.example/i.png"]);
  eq("&amp; in a plain URL is decoded", set.urls[1].loc, "https://site.example/b?x=1&y=2");
  eq("a feed is not an empty sitemap", (await sitemap(`<rss version="2.0"><channel></channel></rss>`)).note, "This is an RSS or Atom feed, not a sitemap: read it with rss_parse.");
  eq("nor is a web page", (await sitemap("<!doctype html><p>Not found</p>")).note, "This document is not a sitemap: it has no <urlset> or <sitemapindex>.");
  eq("an empty urlset has no note", "note" in (await sitemap("<urlset></urlset>")), false);
  eq("locOnly: only the URLs", await sitemap(xml, { locOnly: true }), { type: "urlset", urlCount: 2, truncated: false, urls: ["https://site.example/a?x=1&y=2", "https://site.example/b?x=1&y=2"] });
}

console.log("\n── page_links ──");
async function links(html: string): Promise<{ internal: { url: string; text: string }[]; external: { url: string }[]; other: string[] }> {
  serve(html);
  return JSON.parse((await pageLinksTool.run({ url: URL_ })) as string);
}
{
  const l = await links(`<a href="/don't-stop">Don&#39;t <b>stop</b></a><a href='/b'><svg><title>icon</title></svg>b</a><a href="/b">again</a><a href="#top">x</a><a href="mailto:a@site.example">mail</a>
    <a href="https://other.example/?x=1&amp;y=2">out</a><noscript><a href="/plain">plain</a></noscript><script>box.innerHTML = \`<a href="\${n.url}">\${n.title}</a>\`;</script><!-- <a href="/old">old</a> -->`);
  eq("internal links: whole address, text without tags, once each", l.internal, [
    { url: "https://site.example/don't-stop", text: "Don't  stop" },
    { url: "https://site.example/b", text: "b" },
    { url: "https://site.example/plain", text: "plain" },
  ]);
  eq("external and other links", [l.external[0].url, l.other], ["https://other.example/?x=1&y=2", ["mailto:a@site.example"]]);
  eq("the template of a link in a script is not a link, nor is a commented one", l.internal.some((x) => /\$|old/.test(x.url)), false);
}

console.log("── Text of fetch_extract ──");
eq(
  "entities by number and by name, decoded once",
  extractText("<p>Instagram&#39;s caf&eacute;&nbsp;&#x2019; &amp;lt;b&amp;gt; &lt;i&gt;</p>"),
  "Instagram's café \u2019 &lt;b&gt; <i>",
);

console.log(failed ? `\n${failed} failed` : "\nAll passed");
if (failed) process.exit(1);
