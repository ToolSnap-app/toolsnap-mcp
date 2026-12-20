// Paying for a remote tool call. With an API key the server debits the
// account by itself: nothing to do here. With a wallet, the logic of
// scripts/pay-proxy.mjs: sign the payment the server asked for and retry,
// within a per-call cap. The wallet code (and viem) is imported only here,
// only when a wallet key exists and a signature is actually needed.

import { pathToFileURL } from "node:url";
import type { RpcResponse } from "./remote.js";
import type { Accept, Wallet } from "./wallet.js";

export interface PaymentConfig {
  /** Per-call cap in micro-USDC (TOOLSNAP_MAX_PRICE_USDC, default 0.10). */
  maxPriceMicro: bigint;
  /** TOOLSNAP_PREPAID=1: attach a SpendAuthorization to every tool call. */
  prepaid: boolean;
  /** TOOLSNAP_AUTO_DEPOSIT_USDC in micro-USDC; 0 = never deposit. */
  autoDepositMicro: bigint;
  /** Returns the wallet key, or null; called at most once. */
  walletKey(): string | null;
  /** Where dist/wallet.mjs lives. */
  walletModule: string;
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
export function paymentRequired(resp: RpcResponse | null): { accepts?: Accept[]; resource?: { url?: string } } | null {
  const sc = resp?.result?.structuredContent as { x402Version?: unknown; accepts?: unknown } | undefined;
  if (resp?.result?.isError && sc?.x402Version && Array.isArray(sc.accepts)) return sc as { accepts: Accept[] };
  if (resp?.error?.code === 402) return (resp.error.data ?? {}) as { accepts?: Accept[] };
  return null;
}

export class Payer {
  private wallet: Promise<Wallet | null> | null = null;
  constructor(private cfg: PaymentConfig) {}

  /** Loads the wallet module only if a key exists. Never twice. */
  private getWallet(): Promise<Wallet | null> {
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
   * Run one tools/call, paying if the server asks and a wallet is configured.
   * `signName` is the tool the payment is bound to (the inner one for use_tool).
   */
  async call(send: (meta?: Record<string, unknown>) => Promise<RpcResponse>, signName: string): Promise<RpcResponse> {
    let meta: Record<string, unknown> | undefined;
    if (this.cfg.prepaid) {
      const w = await this.getWallet();
      if (w) meta = { "x402/prepaid-spend": await w.signSpend(signName, this.cfg.maxPriceMicro) };
    }
    const resp = await send(meta);
    const pr = paymentRequired(resp);
    if (!pr) return resp;
    const accept = pr.accepts?.[0];
    if (!accept) return resp; // insufficient balance on an API key, etc.: shown as is

    const isDeposit = String(pr.resource?.url ?? "").includes("account_deposit");
    if (isDeposit) return this.deposit(resp, accept, send, signName);

    const amount = BigInt(accept.amount ?? "0");
    if (amount > this.cfg.maxPriceMicro) {
      return note(resp, `Auto-payment skipped: price ${microToUsdc(amount)} USDC is above TOOLSNAP_MAX_PRICE_USDC=${microToUsdc(this.cfg.maxPriceMicro)}. Raise the cap to allow it.`);
    }
    const w = await this.getWallet();
    if (!w) return resp; // no wallet: the server's notice, untouched
    this.cfg.log(`paying ${microToUsdc(amount)} USDC for ${signName}`);
    return send({ "x402/payment": await w.signPayment(accept) });
  }

  private async deposit(resp: RpcResponse, accept: Accept, send: (meta?: Record<string, unknown>) => Promise<RpcResponse>, signName: string): Promise<RpcResponse> {
    if (!this.cfg.prepaid || this.cfg.autoDepositMicro === 0n) return resp;
    const need = BigInt(accept.amount ?? "0");
    if (this.cfg.autoDepositMicro < need) {
      this.cfg.log(`auto-deposit ${microToUsdc(this.cfg.autoDepositMicro)} is below the minimum ${microToUsdc(need)}: not depositing`);
      return resp;
    }
    const w = await this.getWallet();
    if (!w) return resp;
    this.cfg.log(`prepaid balance empty: depositing ${microToUsdc(this.cfg.autoDepositMicro)} USDC (non-refundable)`);
    const payment = await w.signPayment({ ...accept, amount: this.cfg.autoDepositMicro.toString() });
    const dep = await this.depositCall(payment);
    if (!dep || paymentRequired(dep) || dep.result?.isError) {
      this.cfg.log("deposit failed");
      return resp;
    }
    return send({ "x402/prepaid-spend": await w.signSpend(signName, this.cfg.maxPriceMicro) });
  }

  /** Set by the server: a raw account_deposit call. */
  depositCall: (payment: unknown) => Promise<RpcResponse | null> = async () => null;
}

function note(resp: RpcResponse, text: string): RpcResponse {
  if (resp.error) return { ...resp, error: { ...resp.error, data: { ...(resp.error.data as object), proxy_note: text } } };
  const result = resp.result ?? {};
  return { ...resp, result: { ...result, content: [...(result.content ?? []), { type: "text", text }] } };
}
