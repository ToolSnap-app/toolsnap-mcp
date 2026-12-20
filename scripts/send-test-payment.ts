/**
 * End-to-end x402 test payment for toolsnap-mcp.
 *
 * Asks the server for the price first (an unpaid tools/call returns the x402
 * PaymentRequired), then signs exactly that EIP-3009 TransferWithAuthorization
 * and retries. payTo and amount come from the server's 402, so a change of the
 * receiving wallet (X402_PAY_TO_ADDRESS) never breaks this script again.
 * Network, asset and signing domain stay fixed here, the amount is capped, and
 * EXPECTED_PAY_TO (optional) refuses to sign for any other recipient.
 *
 * Your private key is read from the PAYER_PRIVATE_KEY env var and stays local:
 * it is never sent to the server (only the signature is).
 *
 * Run:
 *   PAYER_PRIVATE_KEY=0xyourkey npx tsx scripts/send-test-payment.ts
 *
 * Optional env:
 *   MCP_URL          (default https://mcp.toolsnap.app/mcp)
 *   TARGET_URL       (default https://example.com, the page screenshot_url will capture)
 *   MAX_PRICE_USDC   (default 0.10) refuse to pay more than this
 *   EXPECTED_PAY_TO  refuse to sign unless the 402 asks to pay this address
 */

import { privateKeyToAccount } from "viem/accounts";
import { getAddress, isAddress, type Address, type Hex } from "viem";

const NETWORK = "eip155:8453";
const USDC_ADDRESS: Address = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const CHAIN_ID = 8453;

const MCP_URL = process.env.MCP_URL ?? "https://mcp.toolsnap.app/mcp";
const TARGET_URL = process.env.TARGET_URL ?? "https://example.com";
const MAX_PRICE_MICRO = BigInt(Math.round(Number(process.env.MAX_PRICE_USDC ?? "0.10") * 1_000_000));

interface Accept {
  scheme: string;
  network: string;
  amount: string;
  asset: string;
  payTo: string;
  maxTimeoutSeconds?: number;
  extra?: Record<string, unknown>;
}

const AUTHORIZATION_TYPES = {
  TransferWithAuthorization: [
    { name: "from", type: "address" },
    { name: "to", type: "address" },
    { name: "value", type: "uint256" },
    { name: "validAfter", type: "uint256" },
    { name: "validBefore", type: "uint256" },
    { name: "nonce", type: "bytes32" },
  ],
} as const;

function randomNonce(): Hex {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return ("0x" +
    Array.from(bytes)
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("")) as Hex;
}

async function callTool(meta?: Record<string, unknown>): Promise<Record<string, unknown>> {
  const res = await fetch(MCP_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "screenshot_url", arguments: { url: TARGET_URL }, ...(meta ? { _meta: meta } : {}) },
    }),
  });
  return (await res.json()) as Record<string, unknown>;
}

/** The 402 arrives as a tool result (isError + structuredContent) or as JSON-RPC error 402. */
function firstAccept(resp: Record<string, unknown>): Accept | null {
  const result = resp.result as Record<string, unknown> | undefined;
  const sc = result?.structuredContent as { accepts?: Accept[] } | undefined;
  if (result?.isError && Array.isArray(sc?.accepts)) return sc!.accepts![0] ?? null;
  const err = resp.error as { code?: number; data?: { accepts?: Accept[] } } | undefined;
  if (err?.code === 402 && Array.isArray(err.data?.accepts)) return err.data!.accepts![0] ?? null;
  return null;
}

function fail(msg: string): never {
  console.error(`ERROR: ${msg}`);
  process.exit(1);
}

async function main(): Promise<void> {
  const key = process.env.PAYER_PRIVATE_KEY;
  if (!key) fail("set PAYER_PRIVATE_KEY (a wallet holding USDC on Base).");

  const account = privateKeyToAccount(key as Hex);

  // 1. Ask for the price.
  const challenge = await callTool();
  const accept = firstAccept(challenge);
  if (!accept) fail(`expected a 402 from screenshot_url, got: ${JSON.stringify(challenge).slice(0, 300)}`);
  if (accept.scheme !== "exact" || accept.network !== NETWORK) fail(`unexpected scheme/network ${accept.scheme} ${accept.network}`);
  if (accept.asset.toLowerCase() !== USDC_ADDRESS.toLowerCase()) fail(`unexpected asset ${accept.asset}`);
  if (!isAddress(accept.payTo)) fail(`bad payTo ${accept.payTo}`);
  const payTo = getAddress(accept.payTo);
  const expected = process.env.EXPECTED_PAY_TO;
  if (expected && payTo.toLowerCase() !== expected.toLowerCase()) fail(`402 asks to pay ${payTo}, not EXPECTED_PAY_TO ${expected}`);
  const value = BigInt(accept.amount);
  if (value <= 0n || value > MAX_PRICE_MICRO) fail(`402 asks ${value} micro-USDC, above the cap ${MAX_PRICE_MICRO}`);

  console.log(`Payer:  ${account.address}`);
  console.log(`Pay to: ${payTo}`);
  console.log(`Amount: ${value} micro-USDC on Base\n`);

  // 2. Sign exactly that and retry.
  const now = Math.floor(Date.now() / 1000);
  const validAfter = String(now - 10);
  const validBefore = String(now + (accept.maxTimeoutSeconds ?? 300));
  const nonce = randomNonce();

  const signature = await account.signTypedData({
    domain: {
      name: "USD Coin",
      version: "2",
      chainId: CHAIN_ID,
      verifyingContract: USDC_ADDRESS,
    },
    types: AUTHORIZATION_TYPES,
    primaryType: "TransferWithAuthorization",
    message: {
      from: account.address,
      to: payTo,
      value,
      validAfter: BigInt(validAfter),
      validBefore: BigInt(validBefore),
      nonce,
    },
  });

  const paymentPayload = {
    x402Version: 2,
    accepted: accept,
    payload: {
      signature,
      authorization: {
        from: account.address,
        to: payTo,
        value: value.toString(),
        validAfter,
        validBefore,
        nonce,
      },
    },
  };

  console.log("Sending paid screenshot_url call...\n");
  const json = await callTool({ "x402/payment": paymentPayload });
  console.log(JSON.stringify(json, null, 2));

  const result = json.result as Record<string, unknown> | undefined;
  const meta = result?._meta as Record<string, unknown> | undefined;
  const settle = meta?.["x402/payment-response"] as Record<string, unknown> | undefined;
  if (settle?.success && settle.transaction) {
    console.log(`\n✅ Settled on-chain. Tx: https://basescan.org/tx/${settle.transaction}`);
  } else if (json.error) {
    console.log(`\n❌ Rejected: ${(json.error as Record<string, unknown>).message}`);
  }
}

main().catch((err) => {
  console.error("Error:", err);
  process.exit(1);
});
