// Spending on remote tool calls, and the limits on it (review of PR #179,
// decisions 1 and 2).
//
// - Every paid call, with an API key or with a wallet, counts against a cap
//   per call (TOOLSNAP_MAX_PRICE_USDC, default 0.10) and a cap per session
//   (TOOLSNAP_MAX_SESSION_USDC, default 1.00). A call that would pass either
//   is refused here, before anything is sent.
// - API key: the server debits the account. The companion checks the list
//   price first (from the server's free `pricing` tool) and counts what the
//   server reports it charged, or the list price when it does not say.
// - Wallet: the logic of scripts/pay-proxy.mjs, but the wallet signs only
//   what is fixed in x402-fixed.ts (Base, USDC, ToolSnap's address, at most
//   600 s); the server only chooses the amount, within the caps. It is off
//   when TOOLSNAP_REMOTE is not the default server. Its code (and viem) is
//   imported only when a signature is actually needed.

import { pathToFileURL } from "node:url";
import type { RpcResponse } from "./remote.js";
import type { Wallet } from "./wallet.js";
import { PAY_MAX_VALID_SECONDS, rejectAccept, type AcceptLike } from "./x402-fixed.js";

export interface PaymentConfig {
  /** Per call, micro-USDC (TOOLSNAP_MAX_PRICE_USDC, default 0.10). */
  maxPriceMicro: bigint;
  /** Per session, micro-USDC (TOOLSNAP_MAX_SESSION_USDC, default 1.00). */
  maxSessionMicro: bigint;
  /** An API key is in use: the server debits it; the wallet is never touched. */
  apiKey: boolean;
  /** The wallet may sign. False when TOOLSNAP_REMOTE is not the default server. */
  walletEnabled: boolean;
  /** Recipient the wallet pays (TOOLSNAP_PAY_TO, default ToolSnap's address). */
  payTo: string;
  /** TOOLSNAP_PREPAID=1: attach a SpendAuthorization to every tool call. */
  prepaid: boolean;
  /** TOOLSNAP_AUTO_DEPOSIT_USDC in micro-USDC; 0 = never deposit. */
  autoDepositMicro: bigint;
  /** Returns the wallet key, or null. Called at most once, never with an API key. */
  walletKey(): string | null;
  /** Where dist/wallet.mjs lives. */
  walletModule: string;
  /** List price (micro-USDC, the balance price) of each paid tool. */
  listPrices(): Promise<Map<string, bigint>>;
  log(msg: string): void;
}

export function usdcToMicro(s: string): bigint {
  const t = String(s).trim();
  if (!/^\d+(\.\d+)?$/.test(t)) throw new Error(`Not an amount in USDC: ${s}`);
  const [whole, frac = ""] = t.split(".");
  return BigInt(whole || "0") * 1_000_000n + BigInt((frac + "000000").slice(0, 6) || "0");
}

export function microToUsdc(micro: bigint): string {
  const frac = (micro % 1_000_000n).toString().padStart(6, "0").replace(/0+$/, "") || "0";
  return `${micro / 1_000_000n}.${frac}`;
}

/** The server's payment-required body, in either of its two shapes, or null. */
export function paymentRequired(resp: RpcResponse | null): { accepts?: AcceptLike[]; resource?: { url?: string } } | null {
  const sc = resp?.result?.structuredContent as { x402Version?: unknown; accepts?: unknown } | undefined;
  if (resp?.result?.isError && sc?.x402Version && Array.isArray(sc.accepts)) return sc as { accepts: AcceptLike[] };
  if (resp?.error?.code === 402) return (resp.error.data ?? {}) as { accepts?: AcceptLike[] };
  return null;
}

/** What the server says it charged, in micro-USDC: a number, 0 when it says it did not charge, null when it does not say. */
function reportedCharge(resp: RpcResponse): bigint | null {
  const meta = (resp.result as { _meta?: Record<string, unknown> } | undefined)?._meta?.["x402/payment-response"] as
    | { success?: unknown; charged_usdc?: unknown }
    | undefined;
  if (!meta) return null;
  if (meta.success !== true) return 0n;
  try {
    return typeof meta.charged_usdc === "string" ? usdcToMicro(meta.charged_usdc) : null;
  } catch {
    return null;
  }
}

const refusal = (text: string): RpcResponse => ({ result: { content: [{ type: "text", text }], isError: true } });

export class Payer {
  private wallet: Promise<Wallet | null> | null = null;
  private prices: Promise<Map<string, bigint>> | null = null;
  private deposited = false;
  /** Spent (or authorized) this session, micro-USDC. */
  spentMicro = 0n;

  constructor(private cfg: PaymentConfig) {}

  /** Set by the server: a raw account_deposit call. */
  depositCall: (payment: unknown) => Promise<RpcResponse | null> = async () => null;

  /** Null when a charge of `price` fits both caps; otherwise the reason, with how to raise the cap. */
  private overCap(price: bigint, tool: string): string | null {
    if (price > this.cfg.maxPriceMicro) {
      return `Not run: ${tool} costs ${microToUsdc(price)} USDC, above the per-call limit TOOLSNAP_MAX_PRICE_USDC=${microToUsdc(this.cfg.maxPriceMicro)}. Raise it in the companion's environment to allow it. Nothing was sent.`;
    }
    if (this.spentMicro + price > this.cfg.maxSessionMicro) {
      return `Not run: this session has spent ${microToUsdc(this.spentMicro)} USDC and ${tool} costs ${microToUsdc(price)}, which would pass the session limit TOOLSNAP_MAX_SESSION_USDC=${microToUsdc(this.cfg.maxSessionMicro)}. Raise it in the companion's environment (or restart the companion) to allow more. Nothing was sent.`;
    }
    return null;
  }

  private async listPrice(tool: string): Promise<bigint> {
    if (!this.prices) {
      this.prices = this.cfg.listPrices().catch((err) => {
        this.cfg.log(`could not read ToolSnap's price list (${err instanceof Error ? err.message : String(err)}); paid calls are counted by what the server reports`);
        this.prices = null;
        return new Map<string, bigint>();
      });
    }
    return (await this.prices).get(tool) ?? 0n;
  }

  /** Loads the wallet module only if a key exists. Never twice, never with an API key. */
  private getWallet(): Promise<Wallet | null> {
    if (this.cfg.apiKey || !this.cfg.walletEnabled) return Promise.resolve(null);
    if (!this.wallet) {
      this.wallet = (async () => {
        let key: string | null;
        try {
          key = this.cfg.walletKey();
        } catch (err) {
          this.cfg.log(err instanceof Error ? err.message : String(err));
          return null;
        }
        if (!key) return null;
        const mod = (await import(pathToFileURL(this.cfg.walletModule).href)) as typeof import("./wallet.js");
        return mod.createWallet(key);
      })();
    }
    return this.wallet;
  }

  /**
   * Run one tools/call within the caps, paying if the server asks and a
   * wallet may. `tool` is what the payment is bound to (the inner tool for use_tool).
   */
  async call(send: (meta?: Record<string, unknown>) => Promise<RpcResponse>, tool: string): Promise<RpcResponse> {
    const balanceMode = this.cfg.apiKey || (this.cfg.prepaid && this.cfg.walletEnabled);
    const list = balanceMode ? await this.listPrice(tool) : 0n;
    if (list > 0n) {
      const why = this.overCap(list, tool);
      if (why) return refusal(why);
    }

    let meta: Record<string, unknown> | undefined;
    if (this.cfg.prepaid && list > 0n) {
      const w = await this.getWallet();
      if (w) meta = { "x402/prepaid-spend": await w.signSpend(tool, list) };
    }
    const resp = await send(meta);
    const pr = paymentRequired(resp);
    if (!pr) {
      this.count(resp, list);
      return resp;
    }
    if (this.cfg.apiKey) return resp; // insufficient balance: shown as is, never paid by a wallet
    const accept = pr.accepts?.[0];
    if (!accept) return resp;
    const isDeposit = String(pr.resource?.url ?? "").includes("account_deposit");
    if (isDeposit) return this.deposit(resp, accept, send, tool);

    if (!this.cfg.walletEnabled) return resp;
    const bad = rejectAccept(accept, this.cfg.payTo);
    if (bad) return note(resp, `Not paid: the server asked for a payment the wallet does not sign (${bad}).`);
    const amount = BigInt(accept.amount as string);
    const why = this.overCap(amount, tool);
    if (why) return note(resp, why.replace("Not run:", "Not paid:"));
    const w = await this.getWallet();
    if (!w) return resp; // no wallet: the server's notice, untouched
    const payment = await w.signPayment({ amount, payTo: this.cfg.payTo, validSeconds: Number(accept.maxTimeoutSeconds ?? 300) || PAY_MAX_VALID_SECONDS });
    // Counted when signed: a signed authorization can be settled.
    this.spentMicro += amount;
    this.cfg.log(`paying ${microToUsdc(amount)} USDC for ${tool} (session total ${microToUsdc(this.spentMicro)})`);
    return send({ "x402/payment": payment });
  }

  private count(resp: RpcResponse, list: bigint): void {
    const reported = reportedCharge(resp);
    if (reported !== null) this.spentMicro += reported;
    else if (list > 0n && !resp.error && !resp.result?.isError) this.spentMicro += list;
  }

  private async deposit(resp: RpcResponse, accept: AcceptLike, send: (meta?: Record<string, unknown>) => Promise<RpcResponse>, tool: string): Promise<RpcResponse> {
    if (!this.cfg.prepaid || this.cfg.autoDepositMicro === 0n || !this.cfg.walletEnabled) return resp;
    if (this.deposited) return note(resp, "Not deposited: the companion makes at most one automatic deposit per run. Top up yourself or restart it.");
    const bad = rejectAccept(accept, this.cfg.payTo);
    if (bad) return note(resp, `Not deposited: the server asked for a payment the wallet does not sign (${bad}).`);
    const need = BigInt(accept.amount as string);
    const amount = this.cfg.autoDepositMicro; // set by the person, never by the server
    if (amount < need) {
      this.cfg.log(`auto-deposit ${microToUsdc(amount)} is below the minimum ${microToUsdc(need)}: not depositing`);
      return resp;
    }
    if (this.spentMicro + amount > this.cfg.maxSessionMicro) {
      return note(resp, `Not deposited: ${microToUsdc(amount)} USDC would pass the session limit TOOLSNAP_MAX_SESSION_USDC=${microToUsdc(this.cfg.maxSessionMicro)}.`);
    }
    const w = await this.getWallet();
    if (!w) return resp;
    this.deposited = true;
    this.spentMicro += amount;
    this.cfg.log(`prepaid balance empty: depositing ${microToUsdc(amount)} USDC (non-refundable)`);
    const dep = await this.depositCall(await w.signPayment({ amount, payTo: this.cfg.payTo, validSeconds: PAY_MAX_VALID_SECONDS }));
    if (!dep || paymentRequired(dep) || dep.result?.isError) {
      this.cfg.log("deposit failed");
      return resp;
    }
    const list = await this.listPrice(tool);
    return send({ "x402/prepaid-spend": await w.signSpend(tool, list > 0n ? list : this.cfg.maxPriceMicro) });
  }
}

function note(resp: RpcResponse, text: string): RpcResponse {
  if (resp.error) return { ...resp, error: { ...resp.error, data: { ...(resp.error.data as object), proxy_note: text } } };
  const result = resp.result ?? {};
  return { ...resp, result: { ...result, content: [...(result.content ?? []), { type: "text", text }] } };
}

/** Reads the server's free `pricing` tool: tool → balance price in micro-USDC, paid tools only. */
export function parsePriceList(resp: RpcResponse): Map<string, bigint> {
  if (resp.error || resp.result?.isError) throw new Error(resp.error?.message ?? "pricing failed");
  const text = (resp.result?.content ?? []).map((c) => c.text ?? "").join("");
  const data = JSON.parse(text) as { tools?: { name?: unknown; tier?: unknown; prepaid_price_usdc?: unknown; price_usdc?: unknown }[] };
  const out = new Map<string, bigint>();
  for (const t of data.tools ?? []) {
    if (typeof t.name !== "string" || t.tier !== "paid") continue;
    const p = typeof t.prepaid_price_usdc === "number" ? t.prepaid_price_usdc : typeof t.price_usdc === "number" ? t.price_usdc : null;
    if (p !== null && p > 0) out.set(t.name, usdcToMicro(p.toFixed(6)));
  }
  return out;
}
