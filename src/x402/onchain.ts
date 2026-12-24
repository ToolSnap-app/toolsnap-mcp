/**
 * Did an EIP-3009 authorization actually pay US? Asked of the chain, not of a
 * settler, and without interpreting event logs to decide it (security review
 * of PR #181, decisions 13, 15 and 16, replacing 1 and 8).
 *
 * Why not logs: EIP-3009 does not bind a nonce to a recipient or an amount,
 * and a transaction can carry any mix of events. A payer can spend the nonce
 * on a transfer to itself (finding N1), or batch k such self-transfers with a
 * single real transfer to us in one multicall, so that "this receipt has the
 * nonce's AuthorizationUsed and a Transfer to us" holds for k authorizations
 * at once (finding H1). Every log-based rule tried so far had such a hole.
 *
 * The rule now: a payment is ONE transaction that
 *   - is sent straight to the USDC contract (tx.to == USDC), so it is not a
 *     multicall and USDC runs exactly one function;
 *   - calls transferWithAuthorization (either overload: v,r,s or bytes
 *     signature) with exactly THIS authorization's parameters: from = payer,
 *     to = our X402_PAY_TO_ADDRESS, value, validAfter, validBefore, nonce;
 *   - has a receipt with status success.
 * Such a call, whoever sends it, moves exactly `value` from the payer to us
 * and spends this nonce. Extra bytes after the arguments are allowed: CDP
 * appends an ERC-8021 builder-code suffix to its settlement calldata, which
 * Solidity ignores (checked on Base: every settlement carrying CDP's
 * `cdp_facil1` code goes straight to USDC with transferWithAuthorization).
 *
 * Lookup: the transaction we know of (our relayer's, or the hash CDP returned)
 * if any; otherwise the one that emitted AuthorizationUsed(payer, nonce), found
 * through the logs but judged by the rule above. Any other transaction that
 * spent the nonce means "unpaid", for good. AuthorizationCanceled(payer,
 * nonce) means "unpaid", for good, too (decision 15).
 *
 * Outcomes:
 *  - paid:       a transaction meeting the rule (its hash is returned; the
 *                caller records it, unique, so it can never count twice).
 *  - unpaid:     the nonce was canceled, was spent by a transaction that is not
 *                this exact call to us, or is not used in a block late enough
 *                to show it, and either nobody else can have sent the transfer
 *                or USDC would refuse it now (balance gone, expired).
 *  - pending:    a transaction we know of is not mined yet, nonce still unused.
 *  - unresolved: the nonce is spent but the transaction is not visible yet (a
 *                lagging load-balanced RPC), ours included, the facilitator may
 *                have sent one and has not said, the chain could not be read, or
 *                every RPC answered from too old a block. Callers withhold and
 *                page a human.
 *
 * "Not used" is only as good as the block it was read at: public RPCs can be
 * 20 s behind. So the nonce is read together with the number and the time of
 * the block that answers, and "not used" counts only from a block after the
 * settler gave up or, if our transaction reverted, after that one. Each attempt
 * starts with a different RPC. What the settler knew counts too
 * (SettlementFacts), as a doubt and never as proof.
 *
 * Reads use retryCount 0 (decision 16): this loop is the retry. RPC calls per
 * check: at most 6 per attempt plus one block-number read, and the expensive
 * branch ends the check, so the worst real case stays near 20.
 */
import {
  createPublicClient,
  getAddress,
  parseAbi,
  parseAbiItem,
  encodeEventTopics,
  decodeAbiParameters,
  toFunctionSelector,
  type Address,
  type Hex,
} from "viem";
import { base } from "viem/chains";
import { USDC_ADDRESS, withoutUrls, type SettlementFacts } from "./middleware.js";
import { baseTransport, type BaseRpcEnv } from "./rpc.js";

const USDC_STATE_ABI = parseAbi([
  "function authorizationState(address authorizer, bytes32 nonce) view returns (bool)",
  "function balanceOf(address account) view returns (uint256)",
]);
/** Multicall3 says which block it runs in, so the state and its block come from one RPC. */
const BLOCK_ABI = parseAbi([
  "function getBlockNumber() view returns (uint256)",
  "function getCurrentBlockTimestamp() view returns (uint256)",
]);

export const AUTHORIZATION_USED_EVENT = parseAbiItem(
  "event AuthorizationUsed(address indexed authorizer, bytes32 indexed nonce)"
);
export const AUTHORIZATION_CANCELED_EVENT = parseAbiItem(
  "event AuthorizationCanceled(address indexed authorizer, bytes32 indexed nonce)"
);

/** The six authorization parameters, then the signature in one of two shapes. */
const TWA_HEAD = [
  { type: "address" },
  { type: "address" },
  { type: "uint256" },
  { type: "uint256" },
  { type: "uint256" },
  { type: "bytes32" },
] as const;
const TWA_SELECTORS = new Map<string, readonly { type: string }[]>([
  [toFunctionSelector("transferWithAuthorization(address,address,uint256,uint256,uint256,bytes32,uint8,bytes32,bytes32)"), [...TWA_HEAD, { type: "uint8" }, { type: "bytes32" }, { type: "bytes32" }]],
  [toFunctionSelector("transferWithAuthorization(address,address,uint256,uint256,uint256,bytes32,bytes)"), [...TWA_HEAD, { type: "bytes" }]],
]);

/**
 * Blocks searched for the nonce's events: 6 minutes on Base (0.2 s a block,
 * measured 2026-12-24). A nonce spent earlier ends "unresolved".
 */
const LOG_WINDOW_BLOCKS = 1_800n;
/**
 * Seconds that the timestamp of a block may run ahead of the clock when a
 * transaction gets into it (under 1 measured), plus our own clock's error.
 */
const BLOCK_CLOCK_MARGIN_S = 2n;

let pollDelaysMs = [0, 2_500, 2_500, 3_000];

/** Test hook: shorten the polling schedule. */
export function setChainPollDelaysForTest(delays: number[]): void {
  pollDelaysMs = delays;
}

export type PaidCheck =
  | { status: "paid"; txHash: string }
  | { status: "unpaid"; reason: string; canceled?: boolean }
  | { status: "pending"; reason: string }
  /** txRuledOut: the transaction we asked about cannot be the payment (it reverted, or is not this one). */
  | { status: "unresolved"; reason: string; txRuledOut?: boolean };

export type PaidCheckEnv = BaseRpcEnv;

/**
 * This authorization, as signed and verified, plus our receiving address and,
 * if settling failed, what the settler knew.
 */
export interface PaidCheckRequest extends SettlementFacts {
  from: string;
  /** Our receiving address (X402_PAY_TO_ADDRESS); verifyPayment already checked authorization.to equals it. */
  payTo: string;
  value: string | bigint;
  validAfter: string | bigint;
  validBefore: string | bigint;
  nonce: string;
}

const sleep = (ms: number) => (ms > 0 ? new Promise((r) => setTimeout(r, ms)) : Promise.resolve());

/**
 * True when `tx` is a call straight to USDC's transferWithAuthorization with
 * exactly this authorization's parameters (trailing calldata allowed).
 */
export function isExactAuthorizationCall(
  tx: { to: string | null; input: string },
  req: { from: string; payTo: string; value: bigint; validAfter: bigint; validBefore: bigint; nonce: string }
): boolean {
  if (!tx.to || tx.to.toLowerCase() !== USDC_ADDRESS.toLowerCase()) return false;
  const input = tx.input.toLowerCase();
  const params = TWA_SELECTORS.get(input.slice(0, 10));
  if (!params) return false;
  try {
    const args = decodeAbiParameters(params, ("0x" + input.slice(10)) as Hex);
    return (
      String(args[0]).toLowerCase() === req.from.toLowerCase() &&
      String(args[1]).toLowerCase() === req.payTo.toLowerCase() &&
      args[2] === req.value &&
      args[3] === req.validAfter &&
      args[4] === req.validBefore &&
      String(args[5]).toLowerCase() === req.nonce.toLowerCase()
    );
  } catch {
    return false;
  }
}

export async function confirmAuthorizationPaid(env: PaidCheckEnv, req: PaidCheckRequest): Promise<PaidCheck> {
  const from = getAddress(req.from) as Address;
  const nonce = req.nonce.toLowerCase() as Hex;
  const want = {
    from,
    payTo: getAddress(req.payTo),
    value: BigInt(req.value),
    validAfter: BigInt(req.validAfter),
    validBefore: BigInt(req.validBefore),
    nonce,
  };
  const [usedSig, authorizerTopic, nonceTopic] = encodeEventTopics({
    abi: [AUTHORIZATION_USED_EVENT],
    eventName: "AuthorizationUsed",
    args: { authorizer: from, nonce },
  }) as Hex[];
  const canceledSig = (encodeEventTopics({ abi: [AUTHORIZATION_CANCELED_EVENT], eventName: "AuthorizationCanceled" }) as Hex[])[0];
  // Every read of an attempt starts with the RPC of its turn, so that one that is
  // behind does not hide in all of them what another already shows.
  const clientFor = (turn: number) => createPublicClient({ chain: base, transport: baseTransport(env, { retryCount: 0, first: turn }) });
  let client = clientFor(0);
  // The settler has just answered: what it did is in the blocks up to here.
  const askedAt = BigInt(Math.floor(Date.now() / 1000));
  /** The nonce, the payer's balance and the block they were read at. */
  const readState = () =>
    client.multicall({
      allowFailure: false,
      contracts: [
        { address: USDC_ADDRESS, abi: USDC_STATE_ABI, functionName: "authorizationState", args: [from, nonce] },
        { address: USDC_ADDRESS, abi: USDC_STATE_ABI, functionName: "balanceOf", args: [from] },
        { address: base.contracts.multicall3.address, abi: BLOCK_ABI, functionName: "getBlockNumber" },
        { address: base.contracts.multicall3.address, abi: BLOCK_ABI, functionName: "getCurrentBlockTimestamp" },
      ],
    });

  const txCache = new Map<string, { to: string | null; input: string } | null>();
  const getTx = async (hash: string) => {
    if (txCache.has(hash)) return txCache.get(hash)!;
    let tx: { to: string | null; input: string } | null = null;
    try {
      tx = (await client.getTransaction({ hash: hash as Hex })) as unknown as { to: string | null; input: string };
    } catch (err) {
      if (!(err instanceof Error && err.name === "TransactionNotFoundError")) throw err;
    }
    if (tx) txCache.set(hash, tx); // a missing tx may appear later: do not cache the miss
    return tx;
  };
  const getReceipt = async (hash: string): Promise<{ status: "success" | "reverted"; blockNumber: bigint } | null> => {
    try {
      return await client.getTransactionReceipt({ hash: hash as Hex });
    } catch (err) {
      if (err instanceof Error && err.name === "TransactionReceiptNotFoundError") return null;
      throw err;
    }
  };

  // Kept across attempts: a later one may ask an RPC that has not seen the receipt.
  let revertedIn: bigint | null = null; // the block where our call reverted
  let notOurs = false; // the hash we were given is of another payment, or another transaction spent the nonce
  // Same for the nonce: once spent it stays spent, so it is not asked again. An
  // RPC that is behind would say "not used", and that reads as "not charged".
  let spent = req.nonceSpent === true;
  let newest = 0n; // the highest block the state was read at
  let latest: bigint | null = null;
  let last: PaidCheck = { status: "unresolved", reason: "not checked" };
  for (const [turn, delay] of pollDelaysMs.entries()) {
    await sleep(delay);
    client = clientFor(turn);
    try {
      // 1. The transaction we know of, if any.
      const tx = req.txHash ? await getTx(req.txHash) : null;
      const oursExact = !!tx && isExactAuthorizationCall(tx, want);
      if (req.txHash && oursExact && revertedIn === null) {
        const receipt = await getReceipt(req.txHash);
        if (receipt?.status === "success") return { status: "paid", txHash: req.txHash };
        revertedIn = receipt?.blockNumber ?? null;
      }
      notOurs ||= !!tx && !oursExact;

      // 2. Is the nonce spent at all?
      if (!spent) {
        const [used, balance, block, time] = await readState();
        spent = used;
        if (!used) {
          const unused = `${revertedIn === null ? "" : `transaction ${req.txHash} reverted, `}authorization not used on-chain`;
          // If ours reverted, whatever beat it is in the same block or before.
          // Not that same block: an RPC may serve it while it is being filled.
          const lateEnough = revertedIn === null ? time > askedAt + BLOCK_CLOCK_MARGIN_S : block > revertedIn;
          // An older block than one already read says nothing new.
          const outdated = block < newest;
          if (!outdated) newest = block;
          const refused = outdated ? null : balance < want.value ? "the payer's USDC balance does not cover it" : time >= want.validBefore ? "it has expired" : null;
          if (outdated && last.status === "unpaid") continue; // nor does it undo what a later one showed
          if (req.txHash && !notOurs && revertedIn === null) last = { status: "pending", reason: `transaction ${req.txHash} not mined yet` };
          else if (!lateEnough) last = { status: "unresolved", reason: `${unused} as of block ${block}, too early to tell` };
          else if (!req.maybeSent && !notOurs) return { status: "unpaid", reason: unused };
          // The facilitator may still get it through: keep looking to the end.
          else if (refused) last = { status: "unpaid", reason: `${unused}, and ${refused}` };
          else last = { status: "unresolved", reason: `${unused} yet, but the facilitator may have sent it` };
          continue;
        }
      }

      // 3. Spent: by what? One query for both events of this (payer, nonce).
      latest ??= await client.getBlockNumber();
      const logs = (await client.request({
        method: "eth_getLogs",
        params: [
          {
            address: USDC_ADDRESS,
            fromBlock: `0x${(latest > LOG_WINDOW_BLOCKS ? latest - LOG_WINDOW_BLOCKS : 0n).toString(16)}`,
            toBlock: "latest",
            topics: [[usedSig, canceledSig], authorizerTopic, nonceTopic],
          },
        ],
      })) as Array<{ topics: Hex[]; transactionHash: Hex }>;
      if (logs.some((l) => l.topics[0]?.toLowerCase() === canceledSig.toLowerCase())) {
        return { status: "unpaid", reason: "authorization canceled on-chain by the payer", canceled: true };
      }
      const usedBy = logs.find((l) => l.topics[0]?.toLowerCase() === usedSig.toLowerCase())?.transactionHash ?? null;
      if (!usedBy) {
        last = { status: "unresolved", reason: "nonce spent on-chain, but the transaction that spent it is not visible yet" };
        continue;
      }
      if (req.txHash && usedBy.toLowerCase() === req.txHash.toLowerCase()) {
        if (tx && !oursExact) {
          return { status: "unpaid", reason: `nonce spent by ${usedBy}, which is not a direct transferWithAuthorization of this authorization to us` };
        }
        // Not seen is not "not ours": the RPC that answered getTx, or the
        // receipt, may be behind the one that served the logs.
        last = { status: "unresolved", reason: `nonce spent by ${usedBy} (ours), ${tx ? "receipt" : "transaction"} not visible yet` };
        continue;
      }
      notOurs = true;
      const theirs = await getTx(usedBy);
      if (!theirs) {
        last = { status: "unresolved", reason: `nonce spent by ${usedBy}, transaction not visible yet` };
        continue;
      }
      if (!isExactAuthorizationCall(theirs, want)) {
        return { status: "unpaid", reason: `nonce spent by ${usedBy}, which is not a direct transferWithAuthorization of this authorization to us` };
      }
      if ((await getReceipt(usedBy))?.status === "success") return { status: "paid", txHash: usedBy };
      last = { status: "unresolved", reason: `nonce spent by ${usedBy}, receipt not visible yet` };
    } catch (err) {
      if (last.status === "unpaid" && !spent) continue; // no news is not a reason to doubt it
      last = { status: "unresolved", reason: `chain read failed: ${withoutUrls(err instanceof Error ? err.message.split("\n")[0] : String(err))}` };
    }
  }
  return last.status === "unresolved" ? { ...last, txRuledOut: revertedIn !== null || notOurs } : last;
}
