/**
 * Unit tests for src/x402/nonce-alert.ts (A5b of the security plan).
 *
 * When settlePayment cannot record the used nonce in KV (quota exhausted),
 * the payment still succeeded and the pager must:
 *  - send ONE Telegram message, with the tx hash;
 *  - stay quiet for the next hour, however many settlements trip it;
 *  - never throw and never block the response (the send goes to waitUntil),
 *    even when Telegram itself is down or unconfigured.
 *
 * And alertPaymentUnresolved: tool names and settlers' error codes carry
 * underscores, which Telegram's legacy Markdown refuses outside a code span when
 * unpaired (the page then goes out twice).
 *
 * Pure logic — captured fetch, fake ExecutionContext. No network.
 *
 * Run: npx tsx test/x402-nonce-alert.ts
 */
import { rpcErrorText } from "../src/x402/middleware.js";
import { alertNonceNotRecorded, alertPaymentUnresolved, resetNonceAlertThrottle, resetPaymentAlertThrottle } from "../src/x402/nonce-alert.js";

let passed = 0;
let failed = 0;
function assert(name: string, condition: boolean, detail = ""): void {
  if (condition) {
    console.log(`  ✓  ${name}`);
    passed++;
  } else {
    console.log(`  ✗  ${name}${detail ? ` — ${detail}` : ""}`);
    failed++;
  }
}

const sent: string[] = [];
const realFetch = globalThis.fetch;
let telegramDown = false;
/** What Telegram's legacy Markdown takes for sure: outside code spans, only escaped characters and paired asterisks. */
function parsesAsLegacyMarkdown(text: string): boolean {
  const outside = text.replace(/`[^`]*`/g, "").replace(/\\[_*`[]/g, "");
  return !/[_`\[]/.test(outside) && (outside.match(/\*/g) ?? []).length % 2 === 0;
}
globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
  if (telegramDown) throw new Error("ECONNRESET");
  const body = JSON.parse(String(init?.body ?? "{}")) as { text?: string };
  sent.push(body.text ?? "");
  return new Response("{}", { status: parsesAsLegacyMarkdown(body.text ?? "") ? 200 : 400 });
}) as typeof fetch;

function makeCtx(): { ctx: Pick<ExecutionContext, "waitUntil">; pending: Promise<unknown>[] } {
  const pending: Promise<unknown>[] = [];
  return { ctx: { waitUntil: (p: Promise<unknown>) => { pending.push(p); } }, pending };
}

// Fake clock: start well past the one-hour window so a reset throttle (0) does not swallow the first page.
const T0 = 10 * 60 * 60 * 1000;
const env = { TELEGRAM_BOT_TOKEN: "t", TELEGRAM_CHAT_ID: "c" };
const info = {
  kind: "deposit" as const,
  payer: "0x1111111111111111111111111111111111111111",
  txHash: "0xdeadbeef",
  nonce: `0x${"ab".repeat(32)}`,
};

async function run(): Promise<void> {
  console.log("\n=== x402 nonce alert ===\n");

  // 1. First trip pages, with the tx hash in the message.
  resetNonceAlertThrottle();
  {
    const { ctx, pending } = makeCtx();
    const paged = alertNonceNotRecorded(env, ctx, info, T0);
    await Promise.all(pending);
    assert("first failure pages", paged === true && sent.length === 1, `sent=${sent.length}`);
    assert("message carries the tx hash", sent[0]?.includes("0xdeadbeef") === true, sent[0]);
    assert("send went through waitUntil, not awaited inline", pending.length === 1);
  }

  // 2. Within the hour: silent, whatever the count.
  {
    const { ctx, pending } = makeCtx();
    let pagedAgain = false;
    for (let i = 0; i < 50; i++) {
      pagedAgain = alertNonceNotRecorded(env, ctx, { ...info, txHash: `0x${i}` }, T0 + 59 * 60 * 1000) || pagedAgain;
    }
    await Promise.all(pending);
    assert("50 more failures inside the hour → no new page", pagedAgain === false && sent.length === 1, `sent=${sent.length}`);
  }

  // 3. After the hour: pages once more.
  {
    const { ctx, pending } = makeCtx();
    const paged = alertNonceNotRecorded(env, ctx, info, T0 + 61 * 60 * 1000);
    await Promise.all(pending);
    assert("next failure after an hour pages again", paged === true && sent.length === 2, `sent=${sent.length}`);
  }

  // 4. Telegram down: no throw, waitUntil promise resolves.
  resetNonceAlertThrottle();
  telegramDown = true;
  {
    const { ctx, pending } = makeCtx();
    let threw = "";
    try {
      alertNonceNotRecorded(env, ctx, info);
      await Promise.all(pending);
    } catch (err) {
      threw = err instanceof Error ? err.message : String(err);
    }
    assert("Telegram down → no throw, waitUntil settles", threw === "", threw);
  }
  telegramDown = false;

  // 5. Unconfigured bot: still no throw.
  resetNonceAlertThrottle();
  {
    const { ctx, pending } = makeCtx();
    let threw = "";
    try {
      alertNonceNotRecorded({}, ctx, info);
      await Promise.all(pending);
    } catch (err) {
      threw = err instanceof Error ? err.message : String(err);
    }
    assert("no TELEGRAM_* configured → no throw", threw === "", threw);
  }

  // 6. Payment unresolved: neither the tool's name nor the reason breaks the Markdown.
  for (const [delivered, reason] of [[false, "unresolved: transaction not visible yet"], [true, "pending: not mined yet"], [false, "unresolved: CDP settle: insufficient_funds `x"]] as const) {
    resetPaymentAlertThrottle();
    sent.length = 0;
    const { ctx, pending } = makeCtx();
    alertPaymentUnresolved(env, ctx, { ...info, kind: "pay_per_call", tool: "image_generate", amountMicro: "20000", reason, delivered }, T0);
    await Promise.all(pending);
    assert(`payment unresolved (${delivered ? "delivered" : "withheld"}, ${reason.split(":").at(-1)?.trim()}): names the tool, sent once`, sent.length === 1 && sent[0].includes("image_generate"), `sent ${sent.length} times: ${sent[0]?.split("\n")[0]}`);
  }

  // 7. A long reason is cut, but never through a hash.
  const [first, second, third] = ["1a", "2b", "3c"].map((b) => `0x${b.repeat(32)}`);
  for (const [reason, whole] of [
    [`unresolved: CDP gave ${first}; ${"x".repeat(150)} nonce spent by ${second}, transaction not visible yet`, [first, second]],
    [`unresolved: CDP gave ${first}; ${"x".repeat(240)} nonce spent by ${third}, transaction not visible yet`, [first]],
    [`${"x".repeat(333)} ${second}, transaction not visible yet`, [second]],
  ] as const) {
    resetPaymentAlertThrottle();
    sent.length = 0;
    const { ctx, pending } = makeCtx();
    alertPaymentUnresolved(env, ctx, { ...info, kind: "pay_per_call", tool: "image_generate", amountMicro: "20000", reason }, T0);
    await Promise.all(pending);
    const line = sent[0]?.split("\n").find((l) => l.startsWith("motivo:")) ?? "";
    const hashes: string[] = line.match(/0x[0-9a-f]*/g) ?? [];
    assert(`reason of ${reason.length} characters: ${whole.length} hash(es), none cut`, hashes.join() === whole.join() && line.length < 420, line);
  }

  // The same for what a client is told of a settler's error.
  const told = rpcErrorText(new Error(`CDP settle: settle_exact_node_failure: ${"x".repeat(120)} ${first} not confirmed`));
  assert("a settler's error is cut without half a hash", told.endsWith("x ") && told.length < 200, told);

  globalThis.fetch = realFetch;
  console.log(`\n  ${passed} passed, ${failed} failed\n`);
  if (failed > 0) process.exit(1);
}

run().catch((err) => {
  console.error("Test runner error:", err);
  process.exit(1);
});
