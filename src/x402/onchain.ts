/**
 * Did an EIP-3009 authorization actually pay us? Asked of the chain, not of a
 * settler (security review of PR #181, decisions 1 to 3).
 *
 * A settler's answer is not enough to decide whether to hand out a paid
 * result or credit a deposit: CDP can answer "pending" and then "nonce used"
 * because its own first transaction already landed; it can time out after
 * submitting; the relayer only knows it submitted, not that the transfer
 * succeeded. The chain is the source of truth:
 *
 *  - a known tx hash: its receipt must be `success` AND carry USDC's
 *    AuthorizationUsed(authorizer, nonce) event;
 *  - otherwise, or if that receipt is missing or reverted:
 *    `authorizationState(from, nonce)` on USDC. `true` means used OR canceled
 *    (the payer can cancel its own authorization, cheaply, on-chain), so a
 *    `true` is confirmed with the AuthorizationUsed event in the recent blocks.
 *    That event exists only when the transfer happened, and the transfer can
 *    only go to the `to` and `value` the payer signed, which verifyPayment
 *    already checked are ours.
 *
 * Polls a few times (Base produces a block every ~2 s) because a submitted
 * transfer may still be in the mempool. RPC calls per check: at most 2 per
 * attempt plus 2 for the event lookup, so 10 with the default schedule, well
 * under the 50 subrequests a Worker invocation may make on Workers Free.
 */
import { createPublicClient, http, getAddress, parseAbiItem, encodeEventTopics, type Address, type Hex } from "viem";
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

/** Blocks searched for AuthorizationUsed: ~1 h on Base, the longest validity verifyPayment accepts. */
const LOG_WINDOW_BLOCKS = 1_800n;

let pollDelaysMs = [0, 2_500, 2_500, 3_000];

/** Test hook: shorten the polling schedule. */
export function setChainPollDelaysForTest(delays: number[]): void {
  pollDelaysMs = delays;
}

export type PaidCheck =
  | { status: "paid"; txHash: string }
  /** The chain says the transfer did not happen (not used, reverted, or canceled). */
  | { status: "unpaid"; reason: string }
  /** The chain could not be read on the last attempt. */
  | { status: "unknown"; reason: string };

export interface PaidCheckEnv {
  BASE_RPC_URL: string;
}

const sleep = (ms: number) => (ms > 0 ? new Promise((r) => setTimeout(r, ms)) : Promise.resolve());

function usedTopics(from: Address, nonce: Hex): Hex[] {
  return encodeEventTopics({ abi: [AUTHORIZATION_USED_EVENT], eventName: "AuthorizationUsed", args: { authorizer: from, nonce } }) as Hex[];
}

export async function confirmAuthorizationPaid(
  env: PaidCheckEnv,
  auth: { from: string; nonce: string; txHash?: string | null }
): Promise<PaidCheck> {
  const from = getAddress(auth.from) as Address;
  const nonce = auth.nonce.toLowerCase() as Hex;
  const topics = usedTopics(from, nonce).map((t) => t.toLowerCase());
  const usdc = USDC_ADDRESS.toLowerCase();
  const client = createPublicClient({ chain: base, transport: http(env.BASE_RPC_URL, { retryCount: 1 }) });

  let last: PaidCheck = { status: "unknown", reason: "not checked" };
  for (const delay of pollDelaysMs) {
    await sleep(delay);
    try {
      let receiptMissing = false;
      if (auth.txHash) {
        let receipt: Awaited<ReturnType<typeof client.getTransactionReceipt>> | null = null;
        try {
          receipt = await client.getTransactionReceipt({ hash: auth.txHash as Hex });
        } catch (err) {
          if (!(err instanceof Error && err.name === "TransactionReceiptNotFoundError")) throw err;
          receiptMissing = true;
        }
        if (
          receipt?.status === "success" &&
          receipt.logs.some(
            (l) =>
              l.address.toLowerCase() === usdc &&
              l.topics.length >= 3 &&
              l.topics.slice(0, 3).every((t, i) => t?.toLowerCase() === topics[i])
          )
        ) {
          return { status: "paid", txHash: receipt.transactionHash };
        }
        // Missing (still pending) or reverted: the authorization may still have
        // been used by another transaction, so ask the contract.
      }
      const used = await client.readContract({
        address: USDC_ADDRESS,
        abi: AUTHORIZATION_STATE_ABI,
        functionName: "authorizationState",
        args: [from, nonce],
      });
      if (used) {
        const latest = await client.getBlockNumber();
        const logs = await client.getLogs({
          address: USDC_ADDRESS,
          event: AUTHORIZATION_USED_EVENT,
          args: { authorizer: from, nonce },
          fromBlock: latest > LOG_WINDOW_BLOCKS ? latest - LOG_WINDOW_BLOCKS : 0n,
          toBlock: latest,
        });
        if (logs.length > 0 && logs[0].transactionHash) return { status: "paid", txHash: logs[0].transactionHash };
        // Used-or-canceled with no transfer event: canceled. Final, no point polling.
        return { status: "unpaid", reason: "authorization canceled on-chain (no AuthorizationUsed event)" };
      }
      // A transaction we know of that is not mined yet may still use it.
      last = receiptMissing
        ? { status: "unknown", reason: `transaction ${auth.txHash} not mined yet` }
        : { status: "unpaid", reason: "authorization not used on-chain" };
    } catch (err) {
      last = { status: "unknown", reason: err instanceof Error ? err.message.split("\n")[0] : String(err) };
    }
  }
  return last;
}
