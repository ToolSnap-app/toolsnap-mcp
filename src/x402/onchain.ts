/**
 * Did an EIP-3009 authorization actually pay US? Asked of the chain, not of a
 * settler (security review of PR #181, decisions 1, 8 and 9).
 *
 * A settler's answer is not enough to decide whether to hand out a paid
 * result or credit a deposit: CDP can answer "pending" and then "nonce used"
 * because its own first transaction already landed; it can time out after
 * submitting; the relayer only knows it submitted, not that the transfer
 * succeeded.
 *
 * Nor is "the nonce is used" enough. EIP-3009 does not bind a nonce to a
 * recipient or an amount: the payer can sign a SECOND authorization with the
 * same nonce, to itself, for one micro-USDC, and mine it. Our transfer then
 * reverts, authorizationState(from, nonce) is true and USDC even emits
 * AuthorizationUsed(from, nonce), all without a cent reaching us (review of
 * PR #181, finding N1). So a payment counts ONLY when one transaction receipt,
 * with status success, carries both of these USDC events:
 *
 *   AuthorizationUsed(authorizer = payer, nonce)
 *   Transfer(from = payer, to = payTo, value >= the authorized value)
 *
 * Lookup order: the receipt of the transaction we know of (relayer or CDP),
 * if any; otherwise authorizationState and, when true, the AuthorizationUsed
 * log in the recent blocks and the receipt of the transaction that emitted it.
 *
 * Outcomes:
 *  - paid:       that receipt exists.
 *  - unpaid:     final: the nonce is not used (and no tx of ours is pending),
 *                or it was used by a transaction that did not pay us.
 *  - pending:    a transaction we know of is not mined yet and the nonce is
 *                still unused.
 *  - unresolved: the nonce is used but the evidence is not visible yet (a
 *                load-balanced RPC lagging on receipts or logs), or the chain
 *                could not be read. Never treated as paid OR as unpaid:
 *                callers withhold and page a human (decision 9).
 *
 * Polls a few times (Base produces a block every ~2 s). RPC calls per check:
 * at most 4 per attempt plus one block-number read, 17 with the default
 * schedule, and only off the happy CDP path.
 */
import { createPublicClient, http, getAddress, parseAbiItem, encodeEventTopics, hexToBigInt, type Address, type Hex } from "viem";
import { base } from "viem/chains";
import { USDC_ADDRESS } from "./middleware.js";

const AUTHORIZATION_STATE_ABI = [
  {
    inputs: [
      { name: "authorizer", type: "address" },
      { name: "nonce", type: "bytes32" },
    ],
    name: "authorizationState",
    outputs: [{ name: "", type: "bool" }],
    stateMutability: "view",
    type: "function",
  },
] as const;

export const AUTHORIZATION_USED_EVENT = parseAbiItem(
  "event AuthorizationUsed(address indexed authorizer, bytes32 indexed nonce)"
);
export const TRANSFER_EVENT = parseAbiItem("event Transfer(address indexed from, address indexed to, uint256 value)");

/** Blocks searched for AuthorizationUsed: ~1 h on Base, the longest validity verifyPayment accepts. */
const LOG_WINDOW_BLOCKS = 1_800n;

let pollDelaysMs = [0, 2_500, 2_500, 3_000];

/** Test hook: shorten the polling schedule. */
export function setChainPollDelaysForTest(delays: number[]): void {
  pollDelaysMs = delays;
}

export type PaidCheck =
  | { status: "paid"; txHash: string }
  | { status: "unpaid"; reason: string }
  | { status: "pending"; reason: string }
  | { status: "unresolved"; reason: string };

export interface PaidCheckEnv {
  BASE_RPC_URL: string;
}

export interface PaidCheckRequest {
  from: string;
  nonce: string;
  /** Our receiving address (X402_PAY_TO_ADDRESS). */
  payTo: string;
  /** The authorized value, micro-USDC: the Transfer to us must be at least this. */
  minValue: bigint;
  /** A transaction we (or CDP) submitted for this authorization, if known. */
  txHash?: string | null;
}

const sleep = (ms: number) => (ms > 0 ? new Promise((r) => setTimeout(r, ms)) : Promise.resolve());

type Log = { address: string; topics: readonly (Hex | null)[] | Hex[]; data: Hex };
type Receipt = { status: "success" | "reverted"; transactionHash: Hex; logs: readonly Log[] };

/** True when this receipt moved at least `minValue` from the payer to us AND used this nonce. */
function receiptPaysUs(r: Receipt, req: { usedTopics: string[]; transferTopics: string[]; minValue: bigint }): boolean {
  if (r.status !== "success") return false;
  const usdc = USDC_ADDRESS.toLowerCase();
  const matches = (l: Log, want: string[]) =>
    l.address.toLowerCase() === usdc && l.topics.length >= want.length && want.every((t, i) => l.topics[i]?.toLowerCase() === t);
  const used = r.logs.some((l) => matches(l, req.usedTopics));
  const paid = r.logs.some((l) => {
    if (!matches(l, req.transferTopics) || !l.data || l.data === "0x") return false;
    try {
      return hexToBigInt(l.data) >= req.minValue;
    } catch {
      return false;
    }
  });
  return used && paid;
}

export async function confirmAuthorizationPaid(env: PaidCheckEnv, req: PaidCheckRequest): Promise<PaidCheck> {
  const from = getAddress(req.from) as Address;
  const payTo = getAddress(req.payTo) as Address;
  const nonce = req.nonce.toLowerCase() as Hex;
  const want = {
    usedTopics: (encodeEventTopics({ abi: [AUTHORIZATION_USED_EVENT], eventName: "AuthorizationUsed", args: { authorizer: from, nonce } }) as Hex[]).map((t) => t.toLowerCase()),
    transferTopics: (encodeEventTopics({ abi: [TRANSFER_EVENT], eventName: "Transfer", args: { from, to: payTo } }) as Hex[]).map((t) => t.toLowerCase()),
    minValue: req.minValue,
  };
  const client = createPublicClient({ chain: base, transport: http(env.BASE_RPC_URL, { retryCount: 1 }) });
  const receiptOf = async (hash: Hex): Promise<Receipt | null> => {
    try {
      return (await client.getTransactionReceipt({ hash })) as unknown as Receipt;
    } catch (err) {
      if (err instanceof Error && err.name === "TransactionReceiptNotFoundError") return null;
      throw err;
    }
  };

  let latest: bigint | null = null;
  let last: PaidCheck = { status: "unresolved", reason: "not checked" };
  for (const delay of pollDelaysMs) {
    await sleep(delay);
    try {
      let ours: Receipt | null = null;
      if (req.txHash) {
        ours = await receiptOf(req.txHash as Hex);
        if (ours && receiptPaysUs(ours, want)) return { status: "paid", txHash: ours.transactionHash };
      }

      const used = await client.readContract({
        address: USDC_ADDRESS,
        abi: AUTHORIZATION_STATE_ABI,
        functionName: "authorizationState",
        args: [from, nonce],
      });
      if (!used) {
        last =
          req.txHash && !ours
            ? { status: "pending", reason: `transaction ${req.txHash} not mined yet` }
            : { status: "unpaid", reason: "authorization not used on-chain" };
        continue;
      }

      // Used (or canceled). Find the transaction that used it and look at what it moved.
      latest ??= await client.getBlockNumber();
      const logs = await client.getLogs({
        address: USDC_ADDRESS,
        event: AUTHORIZATION_USED_EVENT,
        args: { authorizer: from, nonce },
        fromBlock: latest > LOG_WINDOW_BLOCKS ? latest - LOG_WINDOW_BLOCKS : 0n,
      });
      const usedBy = logs[0]?.transactionHash ?? null;
      if (!usedBy) {
        // Canceled, or used by a tx our RPC does not show yet: we cannot tell.
        last = { status: "unresolved", reason: "authorization used or canceled on-chain, no AuthorizationUsed event visible yet" };
        continue;
      }
      const theirs = ours && ours.transactionHash.toLowerCase() === usedBy.toLowerCase() ? ours : await receiptOf(usedBy);
      if (!theirs) {
        last = { status: "unresolved", reason: `authorization used by ${usedBy}, receipt not available yet` };
        continue;
      }
      if (receiptPaysUs(theirs, want)) return { status: "paid", txHash: theirs.transactionHash };
      // A nonce is used once: whatever used it did not pay us, and nothing else ever can.
      return { status: "unpaid", reason: `authorization used by transaction ${usedBy}, which did not transfer the authorized amount to us` };
    } catch (err) {
      last = { status: "unresolved", reason: `chain read failed: ${err instanceof Error ? err.message.split("\n")[0] : String(err)}` };
    }
  }
  return last;
}
