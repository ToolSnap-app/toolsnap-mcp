/**
 * Multicall3 for the simulated RPCs: src/x402/onchain.ts reads the state of a
 * nonce together with the block that answers.
 */
import { decodeFunctionData, encodeFunctionResult, multicall3Abi, toFunctionSelector, type Hex } from "viem";

const MULTICALL3 = "0xca11bde05977b3631167028862be2a173976ca11";
const AGGREGATE3 = toFunctionSelector("aggregate3((address,bool,bytes)[])");
const BLOCK_NUMBER = toFunctionSelector("getBlockNumber()");
const BLOCK_TIME = toFunctionSelector("getCurrentBlockTimestamp()");

export const uint = (n: bigint): Hex => `0x${n.toString(16).padStart(64, "0")}`;
/** Is this eth_call that read? */
export const isStateRead = (method: string, params: any[] | undefined): boolean =>
  method === "eth_call" && String(params?.[0]?.to).toLowerCase() === MULTICALL3 && String(params?.[0]?.data).startsWith(AGGREGATE3);

/** The answer to it: every call through `call`, except those about the block. */
export async function answerStateRead(params: any[], block: { number: bigint; time: bigint }, call: (data: Hex) => unknown): Promise<Hex> {
  const { args } = decodeFunctionData({ abi: multicall3Abi, data: params[0].data as Hex });
  const results = [];
  for (const { callData } of args![0]) {
    const returnData = callData === BLOCK_NUMBER ? uint(block.number) : callData === BLOCK_TIME ? uint(block.time) : ((await call(callData)) as Hex);
    results.push({ success: true, returnData });
  }
  return encodeFunctionResult({ abi: multicall3Abi, functionName: "aggregate3", result: results });
}
