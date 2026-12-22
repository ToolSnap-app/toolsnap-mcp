/**
 * What POST /webhooks/polar does with a verified `order.paid` event: find the
 * account, credit it, and tell Polar whether it has to deliver the event again.
 *
 * Polar takes any 2xx as delivered and retries everything else (10 attempts in
 * 27 to 54 minutes; after that, Redeliver in its dashboard). So an order that
 * was paid and could not be credited, for whatever reason, never gets a 2xx.
 */

import type { Env } from "../index.js";
import { jsonResponse } from "../http.js";
import { writeEvent, type AnalyticsEvent } from "../analytics/logger.js";
import { accountExists } from "./keys.js";
import { creditOrder, getOrCreateAccountByEmail } from "./polar.js";

/** Never rejects: a failure is a 503 and an alert. */
export async function creditPaidOrder(data: Record<string, unknown>, env: Env, ctx: ExecutionContext): Promise<Response> {
  const orderId = typeof data.id === "string" ? data.id : "";
  const log = (event: Pick<AnalyticsEvent, "paymentType" | "detail"> & Partial<AnalyticsEvent>) =>
    writeEvent(env, { toolName: "fiat_webhook", payer: "anon", revenueUsdc: 0, latencyMs: 0, internal: false, ...event }, ctx);

  try {
    // Not Number(): it reads a missing or empty amount as 0, a free order.
    const cents = Number.parseFloat(String(data.total_amount ?? data.amount));
    if (cents === 0) {
      log({ paymentType: "fiat_webhook_ignored", detail: `order ${orderId || "unknown"}: zero amount` });
      return jsonResponse({ ok: true, credited: false });
    }
    if (!orderId || !(cents > 0)) throw new Error("malformed order.paid payload: no order id or no amount");

    const metadata = (data.metadata ?? {}) as Record<string, unknown>;
    const metaAccountId = typeof metadata.account_id === "string" ? metadata.account_id : null;
    const customer = (data.customer ?? {}) as Record<string, unknown>;
    const email =
      (typeof data.customer_email === "string" && data.customer_email) ||
      (typeof customer.email === "string" && customer.email) ||
      null;
    const customerId = typeof data.customer_id === "string" ? data.customer_id : undefined;

    const accountId =
      metaAccountId && (await accountExists(env.PREPAID_DB, metaAccountId))
        ? metaAccountId
        : email
        ? await getOrCreateAccountByEmail(env.PREPAID_DB, email, customerId)
        : null;
    if (!accountId) throw new Error("no known account_id in metadata and no customer email");

    const amountMicro = BigInt(Math.round(cents)) * 10_000n; // cents -> micro-USD
    const { credited } = await creditOrder(env.PREPAID_DB, { orderId, amountMicro, accountId });
    log({
      paymentType: "fiat_deposit_success",
      payer: `account:${accountId}`,
      revenueUsdc: credited ? Number(amountMicro) / 1_000_000 : 0,
      detail: credited ? undefined : "replay (already credited)",
    });
    return jsonResponse({ ok: true, credited });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    // The alert reads the order id from this prefix (alerts/error-alerts.ts).
    log({ paymentType: "fiat_deposit_failed", detail: `order ${orderId || "unknown"}: ${message}` });
    return jsonResponse({ ok: false, error: message }, 503);
  }
}
