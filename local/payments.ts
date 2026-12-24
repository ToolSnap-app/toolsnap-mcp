// Spending on remote tool calls, and the limits on it (review of PR #179,
// decisions 1 and 2).
//
// - Every paid call, with an API key or with a wallet, counts against a cap
//   per call (TOOLSNAP_MAX_PRICE_USDC, default 0.10) and a cap per session
//   (TOOLSNAP_MAX_SESSION_USDC, default 1.00). A call that would pass either
//   is refused here, before anything is sent.
// - API key: the server debits the account. The companion checks the list
//   price first (from the server's free `pricing` tool) and counts what the
//   server reports it charged (a failed call it could not refund included), or
//   the list price when it does not say or cannot tell. When the server
//   announces that it enforces a maximum sent by the client
//   (src/x402/max-charge.ts), every call carries one, and the tools priced by
//   their arguments are allowed.
// - Wallet: the logic of scripts/pay-proxy.mjs, but the wallet signs only
//   what is fixed in x402-fixed.ts (Base, USDC, ToolSnap's address, at most
//   600 s); the server only chooses the amount, within the caps. It is off
//   when TOOLSNAP_REMOTE is not the default server. Its code (and viem) is
//   imported only when a signature is actually needed.
// - A call that the client cancels is looked at again after every wait: right
//   before each signature here, and right before each request in remote.ts.
//   Until something is signed or sent it counts nothing. What was signed stays
//   counted, and a request already sent is never cut: it may be charged anyway.

import { setImmediate as loopTurn } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { MAX_CHARGE_META_KEY } from "../src/x402/max-charge.js";
import { Cancelled, NotDelivered, type Remote, type RpcResponse } from "./remote.js";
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
  /** Addresses the wallet may pay (TOOLSNAP_PAY_TO, else ALLOWED_PAY_TO). */
  allowedPayTo: readonly string[];
  /** TOOLSNAP_PREPAID=1: attach a SpendAuthorization to every tool call. */
  prepaid: boolean;
  /** TOOLSNAP_AUTO_DEPOSIT_USDC in micro-USDC; 0 = never deposit. */
  autoDepositMicro: bigint;
  /** Returns the wallet key, or null. Called at most once, never with an API key. `left` is aborted when the client closes its input. */
  walletKey(left: AbortSignal): Promise<string | null>;
  /** Where dist/wallet.mjs lives. */
  walletModule: string;
  /** The server's price list: balance price (micro-USDC) of each paid tool, and the free tools. */
  listPrices(): Promise<PriceList>;
  /** Whether the server enforces a maximum charge sent with an API key call, as it said at most `maxAgeMs` ago. Rejects if it cannot be reached. */
  enforcesMaxCharge(maxAgeMs?: number): Promise<boolean>;
  /** Sends a signed deposit: depositVia the server. Required: without it, a deposit would be signed and counted, and never sent. */
  depositCall: DepositCall;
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

interface PaymentResponse {
  success?: unknown;
  /** On a failed call: false while the charge has not been given back. */
  refunded?: unknown;
  refund_pending?: unknown;
  charged_usdc?: unknown;
  error?: unknown;
  price_micro_usdc?: unknown;
  max_charge_micro_usdc?: unknown;
}
const paymentResponse = (resp: RpcResponse) => (resp.result as { _meta?: Record<string, unknown> } | undefined)?._meta?.["x402/payment-response"] as PaymentResponse | undefined;

/**
 * What the server says it charged for a call, in micro-USDC. "unknown" when it
 * says that it cannot tell, or says it in a way this version does not know:
 * that never gives a reservation back. Null when it says nothing (a free tool,
 * or a server from before it reported this in its errors).
 */
type Charge = bigint | "unknown" | null;

function reportedCharge(resp: RpcResponse): Charge {
  // An error of the server (src/d1-errors.ts): `charged` is false or "unknown".
  const charged = (resp.error?.data as { charged?: unknown } | null | undefined)?.charged;
  if (charged !== undefined) return charged === false ? 0n : "unknown";
  const meta = paymentResponse(resp);
  if (!meta) return null;
  const { success, refunded, refund_pending, charged_usdc } = meta;
  const silent = refunded === undefined && refund_pending === undefined && charged_usdc === undefined;
  if (success === true && silent) return null;
  // It failed and was refunded, or it was refused before any charge, which says nothing about money.
  if (success === false && refunded !== false) return refunded === true || silent ? 0n : "unknown";
  if (typeof success !== "boolean" || typeof charged_usdc !== "string") return "unknown";
  try {
    const micro = usdcToMicro(charged_usdc);
    // success: false with refunded: false (src/x402/pending-refunds.ts): the charge stands, so it is not 0.
    return success || micro > 0n ? micro : "unknown";
  } catch {
    return "unknown";
  }
}

export interface PriceList {
  paid: Map<string, bigint>;
  free: Set<string>;
}

/**
 * Tools whose price depends on their arguments (fal.ai media): the list price
 * is only a default quote. With an API key the server debits whatever the
 * arguments cost, so they run only when the server enforces the maximum this
 * companion sends; otherwise they are refused here (review of PR #179,
 * decision 12).
 */
export const DYNAMIC_PRICE_TOOLS: ReadonlySet<string> = new Set(["image_generate", "image_upscale", "audio_transcribe", "text_to_speech", "video_generate"]);

/** The most the server accepts as a maximum (15 digits); a per-call limit above it is sent as this. */
const MAX_SENDABLE = 999_999_999_999_999n;

/** Before a call priced by its arguments, the server's announcement is read again if it is older than this. */
export const ANNOUNCEMENT_MAX_AGE_MS = 5 * 60_000;

/** JSON-RPC errors that say the call never ran: a bad message, an unknown method, bad parameters, or a companion too old. */
const NOT_RUN = new Set([-32700, -32600, -32601, -32602]);
const neverRan = (e: NonNullable<RpcResponse["error"]>) => NOT_RUN.has(e.code) || (e.data as { code?: unknown } | undefined)?.code === "client_too_old";

const staysCounted = (micro: bigint) => `${microToUsdc(micro)} USDC stay counted in this session's limit until the companion restarts.`;
const mayBeCharged = (micro: bigint) => (micro > 0n ? `The server may have run and charged this call, so its ${staysCounted(micro)}` : "The server may have run and charged this call.");

/** About a deposit nobody confirmed: a balance of 0 does not prove that it was not paid. */
const checkFirst = (address: string | undefined) => `The money may have left the wallet even if account_balance does not show it. Before you deposit again or restart the companion, look at the USDC transfers of ${address ?? "the wallet"} on Base.`;

/** A call that was sent, and what it holds of the session limit. */
interface Sent {
  tool: string;
  /** Its price, or the per-call limit: the most it may cost. */
  reserved: bigint;
  /** Its price was read (or it is priced by its arguments and carries a maximum). */
  known: boolean;
  dynamic: boolean;
  /** With an API key: the maximum the server is asked to enforce, or null if it does not. */
  max: bigint | null;
  /** A deposit made for this call and already counted: only what the call costs above it counts too. */
  deposit: bigint;
}
const counts = (c: Sent, micro: bigint) => (micro > c.deposit ? micro - c.deposit : 0n);

const refusal = (text: string): RpcResponse => ({ result: { content: [{ type: "text", text }], isError: true } });

/** A raw account_deposit call: not sent once `signal` is aborted; `onSent` runs when it leaves this machine. */
type DepositCall = (payment: unknown, signal?: AbortSignal, onSent?: () => void) => Promise<RpcResponse | null>;
export const depositVia = (remote: Remote): DepositCall => (payment, signal, onSent) => remote.callTool("account_deposit", {}, { "x402/payment": payment }, onSent, signal);

export class Payer {
  private wallet: Promise<Wallet | null> | null = null;
  private left = new AbortController();
  private prices: Promise<PriceList | null> | null = null;
  /** The one automatic deposit of the run. "unconfirmed": signed, and ToolSnap did not say that it was credited. */
  private autoDeposit: "none" | "under way" | "unconfirmed" | "made" = "none";
  /** What ToolSnap answered to a deposit it did not confirm (it may carry the transaction), as ": text", or nothing. */
  private depositFailure = "";
  /** The server charged a call without confirming its maximum: it is no longer trusted to enforce one. */
  private maxChargeUnconfirmed = false;
  /** Tools whose price came from an answer of the server, not from its list. */
  private learned = new Set<string>();
  /** Spent (or authorized) this session, micro-USDC. */
  spentMicro = 0n;

  constructor(private cfg: PaymentConfig) {}

  /**
   * The client closed its input. The calls that wait for a person to give the
   * wallet's key give up, and answer as if there were no wallet: they would pay
   * for an answer that nobody may be there to read. The person is not asked
   * again, so nor does a later call pay with the wallet. Every other call goes on.
   */
  inputClosed(): void {
    this.left.abort();
  }

  /** Null when a charge of `price` fits both caps; otherwise the reason, with how to raise the cap. */
  private overCap(price: bigint, tool: string, why: "known" | "unknown" | "dynamic" = "known"): string | null {
    if (price > this.cfg.maxPriceMicro) {
      return `Not run: ${tool} costs ${microToUsdc(price)} USDC, above the per-call limit TOOLSNAP_MAX_PRICE_USDC=${microToUsdc(this.cfg.maxPriceMicro)}. Raise it in the companion's environment to allow it. Nothing was sent.`;
    }
    if (this.spentMicro + price > this.cfg.maxSessionMicro) {
      const cost = why === "known" ? `costs ${microToUsdc(price)}` : `${why === "dynamic" ? "is priced by its arguments" : "has no known price"}, so it counts as the per-call limit (${microToUsdc(price)})`;
      return `Not run: this session has spent or reserved ${microToUsdc(this.spentMicro)} USDC and ${tool} ${cost}, which would pass the session limit TOOLSNAP_MAX_SESSION_USDC=${microToUsdc(this.cfg.maxSessionMicro)}. Raise it in the companion's environment (or restart the companion) to allow more. Nothing was sent.`;
    }
    return null;
  }

  /**
   * The tool's price: a number for a paid tool; 0n for any other tool when
   * the list loaded (it enumerates the paid ones, so what is missing is free);
   * null only when the list could not be read.
   */
  private async listPrice(tool: string): Promise<bigint | null> {
    if (!this.prices) {
      this.prices = this.cfg.listPrices().catch((err) => {
        this.cfg.log(`could not read ToolSnap's price list (${err instanceof Error ? err.message : String(err)}); every call counts as the per-call limit until it can`);
        this.prices = null;
        return null;
      });
    }
    const list = await this.prices;
    if (!list) return null;
    return list.paid.get(tool) ?? 0n;
  }

  /** Takes the price the server gave for a tool over the one in its list; with none, the list is read again. */
  private async learn(tool: string, price: bigint | null): Promise<void> {
    const list = await this.prices;
    if (price === null || !list) {
      this.prices = null;
      return;
    }
    list.paid.set(tool, price);
    this.learned.add(tool);
  }

  /** Loads the wallet module only if a key exists. Never twice, never with an API key. */
  private getWallet(): Promise<Wallet | null> {
    if (this.cfg.apiKey || !this.cfg.walletEnabled) return Promise.resolve(null);
    if (!this.wallet) {
      this.wallet = (async () => {
        let key: string | null;
        try {
          key = await this.cfg.walletKey(this.left.signal);
        } catch (err) {
          this.cfg.log(err instanceof Error ? err.message : String(err));
          return null;
        }
        if (!key) return null;
        const mod = (await import(pathToFileURL(this.cfg.walletModule).href)) as typeof import("./wallet.js");
        const wallet = await mod.createWallet(key);
        // Loading the module and creating the account block this process for some tenths of a second.
        // What the client sent meanwhile, a cancellation say, waits unread: it is read here, before anything is
        // signed. One turn of the event loop may already be past its input, so there are two.
        await loopTurn();
        await loopTurn();
        return wallet;
      })();
    }
    return this.wallet;
  }

  /**
   * The wallet for one call: null as soon as the call is cancelled, so that it
   * holds nothing while the keychain waits for the person, who may never answer.
   */
  private async walletFor(signal?: AbortSignal): Promise<Wallet | null> {
    if (signal?.aborted) return null;
    const opening = this.getWallet();
    if (!signal) return opening;
    let cancel!: () => void;
    const cancelled = new Promise<null>((r) => (cancel = () => r(null)));
    signal.addEventListener("abort", cancel, { once: true });
    try {
      return await Promise.race([opening, cancelled]);
    } finally {
      signal.removeEventListener("abort", cancel);
    }
  }

  /**
   * Run one tools/call within the caps, paying if the server asks and a
   * wallet may. `tool` is what the payment is bound to (the inner tool for use_tool).
   * `signal` is the client's cancellation; `send` looks at it too, before each request.
   */
  async call(send: (meta?: Record<string, unknown>) => Promise<RpcResponse>, tool: string, signal?: AbortSignal): Promise<RpcResponse> {
    const balanceMode = this.cfg.apiKey || (this.cfg.prepaid && this.cfg.walletEnabled);
    // A tool priced by its arguments, paid from a balance: the call carries
    // the per-call limit as its maximum (signed in a prepaid authorization,
    // or enforced by the server with an API key), and the charge settles it.
    const dynamic = balanceMode && DYNAMIC_PRICE_TOOLS.has(tool);
    // Decisions 10 and 11: in balance mode every call that may cost reserves
    // its price (an unknown price counts as the per-call limit) before it is
    // sent, synchronously, so calls in parallel cannot pass the cap together.
    let reserved = 0n;
    let known = true;
    /** With an API key: the maximum the server is asked to enforce, or null if it does not. */
    let max: bigint | null = null;
    if (balanceMode) {
      const price = dynamic ? null : await this.listPrice(tool);
      if (price === null && !dynamic) known = false;
      const toReserve = price ?? this.cfg.maxPriceMicro;
      if (this.cfg.apiKey) {
        const enforced = await this.cfg.enforcesMaxCharge(dynamic ? ANNOUNCEMENT_MAX_AGE_MS : undefined);
        if (enforced && !this.maxChargeUnconfirmed) {
          // Never more than what is reserved. For a tool the list does not
          // price that is 0: if it charges after all, the server refuses it
          // and says the price, and the next call reserves it (PR #205).
          max = toReserve > MAX_SENDABLE ? MAX_SENDABLE : toReserve;
        } else if (dynamic) {
          return refusal(
            `Not run: ${tool} is priced by its arguments, and this server does not confirm that it holds a call to a maximum sent with an API key, so the companion cannot hold one call to TOOLSNAP_MAX_PRICE_USDC. ` +
              `Use it with a prepaid wallet balance (TOOLSNAP_PREPAID=1, where each call carries a maximum), or connect to ToolSnap's server directly. ${this.maxChargeUnconfirmed ? "Restart the companion to try again" : "The server is asked again every few minutes"}. Nothing was sent.`,
          );
        }
      }
      // Cancelled while the prices were read: nothing is reserved, and the wallet is not opened.
      if (signal?.aborted) throw new Cancelled();
      if (toReserve > 0n) {
        const why = this.overCap(toReserve, tool, dynamic ? "dynamic" : known ? "known" : "unknown");
        if (why) {
          // Over the per-call limit at a price learned from an answer: it may
          // have come down since, so the list is read again for the next call.
          // Not without a maximum: a list that does not name the tool would let
          // that call go out, and be charged, as a free one.
          if (max !== null && toReserve > this.cfg.maxPriceMicro && this.learned.delete(tool)) this.prices = null;
          return refusal(why);
        }
        this.spentMicro += toReserve; // no await between the check and this line
        reserved = toReserve;
      }
    }

    let meta: Record<string, unknown> | undefined;
    if (max !== null) meta = { [MAX_CHARGE_META_KEY]: max.toString() };
    else if (this.cfg.prepaid && reserved > 0n) {
      try {
        const w = await this.walletFor(signal);
        if (signal?.aborted) throw new Cancelled();
        if (w) meta = { "x402/prepaid-spend": await w.signSpend(tool, reserved) };
      } catch (err) {
        this.spentMicro -= reserved; // cancelled, or the wallet failed: nothing was signed
        throw err;
      }
    }
    const c: Sent = { tool, reserved, known, dynamic, max, deposit: 0n };
    const { resp, asked: pr } = await this.run(send, meta, c);
    if (!pr) return resp;
    // Asked to pay: nothing was charged on the balance.
    this.spentMicro -= reserved;
    if (this.cfg.apiKey) return resp; // insufficient balance: shown as is, never paid by a wallet
    if (signal?.aborted) return resp; // cancelled while it was asked: neither paid nor deposited for
    const accept = pr.accepts?.[0];
    if (!accept) return resp;
    const isDeposit = String(pr.resource?.url ?? "").includes("account_deposit");
    if (isDeposit) return this.deposit(resp, accept, send, c, signal);

    if (!this.cfg.walletEnabled) return resp;
    const bad = rejectAccept(accept, this.cfg.allowedPayTo);
    if (bad) return note(resp, `Not paid: ${bad}.`);
    const amount = BigInt(accept.amount as string);
    const payTo = accept.payTo as string;
    const why = this.overCap(amount, tool);
    if (why) return note(resp, why.replace("Not run:", "Not paid:"));
    // Reserved before any await: a signed authorization can be settled.
    this.spentMicro += amount;
    let w: Wallet | null = null;
    let payment: unknown;
    try {
      w = await this.walletFor(signal);
      if (w && !signal?.aborted) payment = await w.signPayment({ amount, payTo, validSeconds: Number(accept.maxTimeoutSeconds ?? 300) || PAY_MAX_VALID_SECONDS });
    } finally {
      if (!payment) this.spentMicro -= amount; // nothing was signed
    }
    if (!w || !payment) return resp; // no wallet, or cancelled while it opened: the server's notice, untouched
    this.cfg.log(`paying ${microToUsdc(amount)} USDC for ${tool} (session total ${microToUsdc(this.spentMicro)})`);
    // Calling again signs another payment, so an answer that is lost or cannot tell says that this one may have been charged.
    const signed = `A payment of ${microToUsdc(amount)} USDC was signed for this call and ToolSnap may have charged it. Before you call it again, which signs another payment, look at the USDC transfers of ${w.address} on Base: it can still appear there for up to ${PAY_MAX_VALID_SECONDS / 60} minutes. Its ${staysCounted(amount)}`;
    let answer: RpcResponse;
    try {
      answer = await send({ "x402/payment": payment });
    } catch (err) {
      if (err instanceof NotDelivered) throw err; // it never reached the tools: nobody charged it
      throw new Error(`${(err instanceof Error ? err.message : String(err)).replace(/\.$/, "")}. ${signed}`);
    }
    const charge = reportedCharge(answer);
    const silent = charge === null && answer.error && !neverRan(answer.error) && !paymentRequired(answer);
    if (!answer.error || !(charge === "unknown" || silent)) return answer;
    return { ...answer, error: { ...answer.error, message: `${String(answer.error.message).replace(/\.$/, "")}. ${signed}` } };
  }

  /**
   * Sends a call that has reserved what it may cost, and settles that with the
   * answer. When the server asks to be paid instead, nothing was charged:
   * `asked` says so, and the caller gives the reservation back.
   */
  private async run(send: (meta?: Record<string, unknown>) => Promise<RpcResponse>, meta: Record<string, unknown> | undefined, c: Sent): Promise<{ resp: RpcResponse; asked: ReturnType<typeof paymentRequired> }> {
    const { tool, reserved, known, dynamic, max } = c;
    const held = counts(c, reserved);
    let resp: RpcResponse;
    try {
      resp = await send(meta);
    } catch (err) {
      if (reserved === 0n) throw err;
      if (err instanceof NotDelivered) {
        // Cancelled once its authorization was signed: what is signed stays counted.
        if (!(err instanceof Cancelled && meta?.["x402/prepaid-spend"])) this.spentMicro -= held;
        throw err;
      }
      // Timeout, cut connection, unreadable answer: the server may have run
      // the call and charged it, so its reservation stays counted.
      throw new Error(`${(err instanceof Error ? err.message : String(err)).replace(/\.$/, "")}. ${mayBeCharged(held)}`);
    }
    const charge = reportedCharge(resp);
    const asked = paymentRequired(resp);
    // An answer that asks for payment and also reports a charge, or that it cannot tell, is not paid again.
    if (asked && charge !== "unknown" && (charge ?? 0n) === 0n) return { resp, asked };
    if (resp.error && reserved > 0n && (charge === "unknown" || (charge === null && !neverRan(resp.error)))) {
      // An error of the server itself (its database, say), which may come after the charge.
      // One that says "unknown" explains itself; only the session's limit is left to tell.
      const why = charge === null ? ` ${mayBeCharged(held)}` : held > 0n ? ` Its ${staysCounted(held)}` : "";
      return { resp: { ...resp, error: { ...resp.error, message: `${String(resp.error.message).replace(/\.$/, "")}.${why}` } }, asked: null };
    }
    // Silent about the charge: a known price, or the maximum a dynamic call carried, stays counted.
    const counted = this.settle(resp, charge, c);
    // Charged more than reserved (a server that enforces no maximum): from now on, that is its price.
    if (!dynamic && known && typeof charge === "bigint" && charge > reserved) await this.learn(tool, charge);
    const answer = max === null ? resp : await this.afterMax(resp, charge, max, tool);
    // Failed and still charged: a refund that comes later is not seen here.
    return { resp: resp.result?.isError && counted > 0n ? note(answer, `Even if it is refunded later, its ${staysCounted(counted)}`) : answer, asked: null };
  }

  /** With an API key and a maximum sent: checks that the server applied it, and explains a refusal over it. */
  private async afterMax(resp: RpcResponse, charge: Charge, max: bigint, tool: string): Promise<RpcResponse> {
    const p = paymentResponse(resp);
    const charged = p?.success === true || p?.refunded === false;
    if (charged && (p.max_charge_micro_usdc !== max.toString() || (typeof charge === "bigint" && charge > max))) {
      this.maxChargeUnconfirmed = true;
      this.cfg.log(`ToolSnap charged ${tool} without confirming the maximum sent with the call: tools priced by their arguments are refused until the companion restarts`);
      return resp;
    }
    if (p?.error !== "max_charge_exceeded") return resp;
    if (max >= this.cfg.maxPriceMicro || max === MAX_SENDABLE) {
      return note(resp, `That maximum is the companion's per-call limit, TOOLSNAP_MAX_PRICE_USDC=${microToUsdc(this.cfg.maxPriceMicro)}. Raise it in the companion's environment to allow this call.`);
    }
    // The maximum was the list price and the server asks for more. Its price is
    // taken for the next call, where both limits apply to it.
    await this.learn(tool, typeof p.price_micro_usdc === "string" && /^[0-9]{1,15}$/.test(p.price_micro_usdc) ? BigInt(p.price_micro_usdc) : null);
    return note(resp, `That maximum was the price of ${tool} in the list the companion read${max === 0n ? " (it did not say that it is paid)" : ""}. Call it again to accept the server's price, if it is within TOOLSNAP_MAX_PRICE_USDC=${microToUsdc(this.cfg.maxPriceMicro)}.`);
  }

  /**
   * Replaces the reservation by what the server reports it charged, and returns
   * what stays counted for the call. If the server cannot tell, the reservation stays; if it
   * says nothing, a known price stays and an unknown one is released.
   */
  private settle(resp: RpcResponse, charge: Charge, c: Sent): bigint {
    let actual: bigint;
    if (typeof charge === "bigint") actual = charge;
    else if (charge === "unknown") actual = c.reserved;
    else if (resp.error || resp.result?.isError) actual = 0n;
    else actual = c.known ? c.reserved : 0n;
    this.spentMicro += counts(c, actual) - counts(c, c.reserved);
    return counts(c, actual);
  }

  /**
   * The balance does not cover a call: makes the one automatic deposit of the
   * run and sends the call again. The deposit counts whole, and the call only
   * in what it costs above it: together they never count less than what left
   * the wallet, nor less than what the calls cost.
   */
  private async deposit(resp: RpcResponse, accept: AcceptLike, send: (meta?: Record<string, unknown>) => Promise<RpcResponse>, call: Sent, signal?: AbortSignal): Promise<RpcResponse> {
    if (!this.cfg.prepaid || this.cfg.autoDepositMicro === 0n || !this.cfg.walletEnabled) return resp;
    const amount = this.cfg.autoDepositMicro; // set by the person, never by the server
    if (this.autoDeposit === "under way") return note(resp, `Not deposited again: an automatic deposit of ${microToUsdc(amount)} USDC is under way. Call it again in a moment.`);
    if (this.autoDeposit === "unconfirmed") return note(resp, `Not deposited again: ToolSnap did not confirm the automatic deposit of ${microToUsdc(amount)} USDC signed before${this.depositFailure}. ${checkFirst((await this.getWallet())?.address)}`);
    if (this.autoDeposit === "made") {
      const once = `the companion makes at most one automatic deposit per run, and it already made one of ${microToUsdc(amount)} USDC`;
      // The answer may have crossed with that deposit: the balance may cover the call by now.
      return note(resp, call.tool === "account_deposit" ? `Not deposited: ${once}. Top up yourself or restart it.` : `Not deposited: ${once}. Call it again, and top up yourself only if the balance still does not cover it.`);
    }
    const bad = rejectAccept(accept, this.cfg.allowedPayTo);
    if (bad) return note(resp, `Not deposited: ${bad}.`);
    const need = BigInt(accept.amount as string);
    if (amount < need) {
      this.cfg.log(`auto-deposit ${microToUsdc(amount)} is below the minimum ${microToUsdc(need)}: not depositing`);
      return resp;
    }
    // Asked for by name: the deposit is the call, and there is nothing to send after it.
    // It goes to the wallet's own balance: a credit_to in the call is not passed on.
    const only = call.tool === "account_deposit";
    if (!only && call.reserved === 0n) return note(resp, `Not deposited: ToolSnap's price list does not price ${call.tool}, so there is no maximum to sign for it.`);
    const c: Sent = { ...call, reserved: only ? 0n : call.reserved, deposit: amount };
    const extra = counts(c, c.reserved);
    if (this.spentMicro + amount + extra > this.cfg.maxSessionMicro) {
      return note(resp, `Not deposited: ${microToUsdc(amount + extra)} USDC would pass the session limit TOOLSNAP_MAX_SESSION_USDC=${microToUsdc(this.cfg.maxSessionMicro)}.`);
    }
    this.autoDeposit = "under way"; // with the next line, before any await
    this.spentMicro += amount + extra;
    let w: Wallet | null = null;
    let payment: unknown;
    try {
      w = await this.walletFor(signal);
      if (w && !signal?.aborted) payment = await w.signPayment({ amount, payTo: accept.payTo as string, validSeconds: PAY_MAX_VALID_SECONDS });
    } finally {
      if (!payment) {
        // No wallet, it failed, or the call was cancelled: nothing was signed.
        this.autoDeposit = "none";
        this.spentMicro -= amount + extra;
      }
    }
    if (!w || !payment) return resp;
    this.cfg.log(`prepaid balance empty: depositing ${microToUsdc(amount)} USDC (non-refundable)`);
    let dep: RpcResponse | null = null;
    let failure = "";
    let left = false;
    try {
      dep = await this.cfg.depositCall(payment, signal, () => void (left = true));
    } catch (err) {
      if (err instanceof Cancelled && !left) {
        // Signed and never sent: it stays counted like all that is signed, but nobody can credit it, so the next call may deposit.
        this.autoDeposit = "none";
        this.spentMicro -= extra;
        this.cfg.log("the call was cancelled: the deposit was not sent");
        return resp;
      }
      failure = err instanceof Error ? err.message : String(err);
    }
    if (!dep || dep.error || dep.result?.isError) {
      // What was signed can still be settled, so the deposit stays counted. The call is not sent again.
      this.autoDeposit = "unconfirmed";
      this.spentMicro -= extra;
      failure ||= dep?.error ? str(dep.error.message) : textOf(dep);
      // The transaction, if any, comes first; what follows may be a long internal error.
      failure = failure.split("\n")[0].slice(0, 300).trim();
      this.depositFailure = failure ? `: ${failure.replace(/\.$/, "")}` : "";
      this.cfg.log(`deposit not confirmed${failure ? `: ${failure}` : ""}`);
      return note(resp, `An automatic deposit of ${microToUsdc(amount)} USDC was signed, but ToolSnap did not confirm it${this.depositFailure}. ${checkFirst(w.address)} Its ${staysCounted(amount)}`);
    }
    this.autoDeposit = "made";
    if (only) return dep;
    // Whatever becomes of the call, its answer says that this money left the wallet.
    const made = `An automatic deposit of ${microToUsdc(amount)} USDC (non-refundable) was made for this call, to the balance of ${w.address}.`;
    if (signal?.aborted) {
      // Cancelled while the deposit was made: the deposit stands, and the call is not signed again.
      this.spentMicro -= extra;
      return note(resp, made);
    }
    try {
      // Signed for what the call reserved, as the first time: never for more.
      const spend = await w.signSpend(c.tool, c.reserved).catch((err) => {
        this.spentMicro -= extra; // the call was not signed: only the deposit stays
        throw err;
      });
      const { resp: again, asked } = await this.run(send, { "x402/prepaid-spend": spend }, c);
      if (asked) this.spentMicro -= extra;
      return note(again, made);
    } catch (err) {
      const text = `${(err instanceof Error ? err.message : String(err)).replace(/\.$/, "")}. ${made}`;
      throw err instanceof NotDelivered ? new NotDelivered(text) : new Error(text);
    }
  }
}

const str = (v: unknown) => (typeof v === "string" ? v : "");
/** The text of a result, whatever its shape. */
const textOf = (resp: RpcResponse | null) => {
  const content: unknown = resp?.result?.content;
  return Array.isArray(content) ? content.map((p) => str(p?.text)).join(" ").trim() : "";
};

/** Adds a line of the companion to an answer. In an error it goes in the message too: clients rarely show `data`. */
function note(resp: RpcResponse, text: string): RpcResponse {
  if (resp.error) {
    const data: unknown = resp.error.data;
    return { ...resp, error: { ...resp.error, message: `${String(resp.error.message).replace(/\.$/, "")}. ${text}`, data: { ...(typeof data === "object" ? data : { data }), proxy_note: text } } };
  }
  const result = resp.result ?? {};
  // A content that is not a list is kept as text: this may be the answer of a call already paid.
  const content: unknown = result.content ?? [];
  const before = Array.isArray(content) ? content : [{ type: "text", text: typeof content === "string" ? content : JSON.stringify(content) }];
  return { ...resp, result: { ...result, content: [...before, { type: "text", text }] } };
}

/** Reads the server's free `pricing` tool: balance price in micro-USDC of each paid tool, and the free tools. */
export function parsePriceList(resp: RpcResponse): PriceList {
  if (resp.error || resp.result?.isError) throw new Error(resp.error?.message ?? "pricing failed");
  const text = (resp.result?.content ?? []).map((c) => c.text ?? "").join("");
  const data = JSON.parse(text) as { tools?: { name?: unknown; tier?: unknown; prepaid_price_usdc?: unknown; price_usdc?: unknown }[] };
  const out: PriceList = { paid: new Map(), free: new Set() };
  for (const t of data.tools ?? []) {
    if (typeof t.name !== "string") continue;
    if (t.tier === "free") {
      out.free.add(t.name);
      continue;
    }
    if (t.tier !== "paid") continue;
    const p = typeof t.prepaid_price_usdc === "number" ? t.prepaid_price_usdc : typeof t.price_usdc === "number" ? t.price_usdc : null;
    if (p !== null && p > 0) out.paid.set(t.name, usdcToMicro(p.toFixed(6)));
  }
  return out;
}
