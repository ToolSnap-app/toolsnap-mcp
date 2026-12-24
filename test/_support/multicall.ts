/**
 * Multicall3 for the simulated RPCs. Two reads go through it: verifyPayment's of
 * the payer (sanctions lists, balance, nonce) and the one that
 * src/x402/onchain.ts makes of a nonce together with the block that answers.
 */
import { decodeFunctionData, encodeFunctionResult, multicall3Abi, toFunctionSelector, type Hex } from "viem";

const MULTICALL3 = "0xca11bde05977b3631167028862be2a173976ca11";
const AGGREGATE3 = toFunctionSelector("aggregate3((address,bool,bytes)[])");
const BLOCK_NUMBER = toFunctionSelector("getBlockNumber()");
const BLOCK_TIME = toFunctionSelector("getCurrentBlockTimestamp()");

const IS_SANCTIONED = toFunctionSelector("isSanctioned(address)");
const IS_BLACKLISTED = toFunctionSelector("isBlacklisted(address)");
/** Chainalysis' oracle on Base, as its documentation gives it, and USDC. */
const ORACLE = "0x3a91a31cb3dc49b4db9ce721f50a9d076c8d739b";
const USDC = "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913";

export const uint = (n: bigint): Hex => `0x${n.toString(16).padStart(64, "0")}`;
const isMulticall = (method: string, params: any[] | undefined): boolean =>
  method === "eth_call" && String(params?.[0]?.to).toLowerCase() === MULTICALL3 && String(params?.[0]?.data).startsWith(AGGREGATE3);
/** Is this eth_call the read of a nonce and its block? */
export const isStateRead = (method: string, params: any[] | undefined): boolean => isMulticall(method, params) && String(params![0].data).includes(BLOCK_NUMBER.slice(2));
/** And this one, the read of the payer? */
export const isPayerRead = (method: string, params: any[] | undefined): boolean => isMulticall(method, params) && !isStateRead(method, params);

/** The answer to the first: every call through `call`, except those about the block. */
export async function answerStateRead(params: any[], block: { number: bigint; time: bigint }, call: (data: Hex) => unknown): Promise<Hex> {
  const { args } = decodeFunctionData({ abi: multicall3Abi, data: params[0].data as Hex });
  const results = [];
  for (const { callData } of args![0]) {
    const returnData = callData === BLOCK_NUMBER ? uint(block.number) : callData === BLOCK_TIME ? uint(block.time) : ((await call(callData)) as Hex);
    results.push({ success: true, returnData });
  }
  return encodeFunctionResult({ abi: multicall3Abi, functionName: "aggregate3", result: results });
}

/** Who is on each list (lowercase), and whether the oracle answers. */
export interface Lists {
  sanctioned: Set<string>;
  blacklisted: Set<string>;
  /** "reverts", or "empty": what a call to an address with no code returns. */
  oracle: "answers" | "reverts" | "empty";
}
export const noLists = (): Lists => ({ sanctioned: new Set(), blacklisted: new Set(), oracle: "answers" });

/** The answer to the read of the payer: the lists here, only at their own addresses, and the rest through `call`. */
export async function answerPayerRead(params: any[], lists: Lists, call: (data: Hex) => unknown): Promise<Hex> {
  const { args } = decodeFunctionData({ abi: multicall3Abi, data: params[0].data as Hex });
  const results = [];
  for (const { target, allowFailure, callData } of args![0]) {
    const to = target.toLowerCase();
    const who = `0x${callData.slice(-40)}`;
    let answer: { success: boolean; returnData: Hex };
    if (callData.startsWith(IS_SANCTIONED)) {
      if (to !== ORACLE) throw new Error(`isSanctioned asked to ${target}`);
      answer = lists.oracle === "answers" ? { success: true, returnData: uint(lists.sanctioned.has(who) ? 1n : 0n) } : { success: lists.oracle === "empty", returnData: "0x" };
    } else {
      if (to !== USDC) throw new Error(`${callData.slice(0, 10)} asked to ${target}`);
      answer = { success: true, returnData: callData.startsWith(IS_BLACKLISTED) ? uint(lists.blacklisted.has(who) ? 1n : 0n) : ((await call(callData)) as Hex) };
    }
    if (!answer.success && !allowFailure) throw new Error("execution reverted: Multicall3: call failed");
    results.push(answer);
  }
  return encodeFunctionResult({ abi: multicall3Abi, functionName: "aggregate3", result: results });
}
