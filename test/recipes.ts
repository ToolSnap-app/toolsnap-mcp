/**
 * The recipes (src/recipes.ts) are prose that agents execute, so nothing but
 * this test notices when a tool is renamed, a price changes or a field of an
 * answer disappears:
 *  - every tool a recipe lists exists and is used in its prompt, labelled free
 *    or paid as the server charges it, and no paid tool is named unlisted;
 *  - every "$" amount is the current price of a paid tool of that recipe (or
 *    of ten calls to it, which the examples use);
 *  - every other snake_case word is a real argument or field.
 *
 * Run: npx tsx test/recipes.ts
 */
import { RECIPES, recipeMenu } from "../src/recipes.js";
import { tools } from "../src/tools/index.js";
import { webpageMetadataTool } from "../src/tools/webpage-metadata.js";
import { getToolPrice, requiresPayment } from "../src/x402/middleware.js";

let failed = 0;
function check(name: string, problems: string[]): void {
  if (problems.length) failed++;
  console.log(`  ${problems.length ? "✗" : "✓"}  ${name}${problems.length ? `: ${problems.join("; ")}` : ""}`);
}

const registry = new Map(tools.map((t) => [t.name, t]));
/** Named by the shared preamble, not steps of a recipe. */
const PREAMBLE_TOOLS = new Set(["use_tool", "account_balance", "wallet_setup"]);

/** Fields of the seo record, from the tool itself, on a page that has every optional one. */
async function seoFields(): Promise<string[]> {
  const html = `<title>a</title><title>b</title>${"<h1>x</h1>".repeat(6)}<div id="root"></div><script type="application/ld+json">{</script><link rel="alternate" hreflang="en" href="/en">`;
  // Answered from another address, as after a redirect.
  globalThis.fetch = (async () =>
    Object.defineProperty(new Response(html, { headers: { "content-type": "text/html" } }), "url", { value: "https://site.example/new" })) as typeof fetch;
  return Object.keys(JSON.parse((await webpageMetadataTool.run({ url: "https://site.example/", seo: true })) as string));
}

const args = tools.flatMap((t) => Object.keys((t.inputSchema as { properties?: object }).properties ?? {}));
const known = new Set([...args, ...(await seoFields())]);
const cents = (usd: string | number): number => Math.round(Number(usd) * 100_000);

for (const recipe of RECIPES) {
  console.log(`\n── ${recipe.id} ──`);
  const listed = recipe.tools.map((entry) => ({ entry, name: entry.split(" ")[0], label: /\((free|paid)\b/.exec(entry)?.[1] }));
  const names = listed.map((t) => t.name);
  const text = `${recipe.summary}\n${recipe.est_cost}\n${recipe.prompt}`;

  check("the tools it lists exist", names.filter((n) => !registry.has(n)));
  check(
    "each one is labelled free or paid as the server charges it",
    listed.filter((t) => t.label !== (requiresPayment(t.name) ? "paid" : "free")).map((t) => t.entry)
  );

  const words = [...new Set(text.match(/\b[a-z0-9]+(?:_[a-z0-9]+)+\b/g) ?? [])];
  const used = words.filter((w) => registry.has(w) && !PREAMBLE_TOOLS.has(w));
  check("the prompt uses the tools it lists", names.filter((n) => !used.includes(n)));
  // A free tool may be mentioned in passing; a paid one never without its price.
  check("and lists every paid one it names", used.filter((w) => requiresPayment(w) && !names.includes(w)));
  check("other snake_case words are arguments or fields that exist", words.filter((w) => !registry.has(w) && !known.has(w)));

  const paid = names.filter((n) => registry.has(n) && requiresPayment(n)).map((n) => ({ n, p: getToolPrice(n, {}) }));
  const allowed = new Set([0, ...paid.flatMap(({ p }) => [1, 10].flatMap((k) => [cents(p.payPerCallStr) * k, cents(p.prepaidStr) * k]))]);
  const amounts = [...text.matchAll(/\$(\d+(?:\.\d+)?)/g)].map((m) => m[1]);
  check("every amount is a current price", amounts.filter((a) => !allowed.has(cents(a))).map((a) => `$${a}`));
  check(
    "the cost note gives the price of each paid tool",
    paid.filter(({ n, p }) => !recipe.est_cost.includes(n) || !recipe.est_cost.includes(`$${p.payPerCallStr}`)).map(({ n }) => n)
  );
}

console.log("\n── Shared ──");
check("no recipe suggests a paid call as a test", RECIPES.filter((r) => /attempt one paid call/i.test(r.prompt)).map((r) => r.id));
check("the menu leaves the prompts out", recipeMenu().filter((r) => "prompt" in r).map((r) => r.id));

console.log(failed ? `\n${failed} failed` : "\nAll passed");
if (failed) process.exit(1);
