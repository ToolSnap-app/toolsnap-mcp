// x402 signing for the companion, built as a separate file (dist/wallet.mjs)
// and imported only when a wallet is configured and a payment is needed.
// The default start never loads this file, so viem is never loaded either.
//
// Ported from scripts/pay-proxy.mjs: the same EIP-3009 payment and the same
// prepaid SpendAuthorization. The private key stays in this process; only
// signatures are sent.

import { privateKeyToAccount } from "viem/accounts";

export interface Accept {
  scheme?: string;
  network?: string;
  amount: string;
  asset: string;
  payTo: string;
  maxTimeoutSeconds?: number;
  extra?: { name?: string; version?: string };
}

function randomNonce(): `0x${string}` {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return `0x${Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("")}`;
}

function chainIdFromNetwork(network: unknown): number {
  const m = /^eip155:(\d+)$/.exec(String(network ?? ""));
  return m ? Number(m[1]) : 8453;
}

export function createWallet(privateKey: string) {
  const account = privateKeyToAccount(privateKey as `0x${string}`);
  return {
    address: account.address,

    /** EIP-3009 TransferWithAuthorization for `accept`, as an x402 PaymentPayload. */
    async signPayment(accept: Accept) {
      const now = Math.floor(Date.now() / 1000);
      const validAfter = String(now - 10);
      const validBefore = String(now + (accept.maxTimeoutSeconds ?? 300));
      const nonce = randomNonce();
      const signature = await account.signTypedData({
        domain: {
          name: accept.extra?.name ?? "USD Coin",
          version: accept.extra?.version ?? "2",
          chainId: chainIdFromNetwork(accept.network),
          verifyingContract: accept.asset as `0x${string}`,
        },
        types: {
          TransferWithAuthorization: [
            { name: "from", type: "address" },
            { name: "to", type: "address" },
            { name: "value", type: "uint256" },
            { name: "validAfter", type: "uint256" },
            { name: "validBefore", type: "uint256" },
            { name: "nonce", type: "bytes32" },
          ],
        },
        primaryType: "TransferWithAuthorization",
        message: {
          from: account.address,
          to: accept.payTo as `0x${string}`,
          value: BigInt(accept.amount),
          validAfter: BigInt(validAfter),
          validBefore: BigInt(validBefore),
          nonce,
        },
      });
      return {
        x402Version: 2,
        accepted: accept,
        payload: {
          signature,
          authorization: { from: account.address, to: accept.payTo, value: String(accept.amount), validAfter, validBefore, nonce },
        },
      };
    },

    /** Prepaid SpendAuthorization (it cannot move on-chain funds). */
    async signSpend(tool: string, maxAmountMicro: bigint) {
      const validBefore = String(Math.floor(Date.now() / 1000) + 300);
      const nonce = randomNonce();
      const signature = await account.signTypedData({
        domain: { name: "ToolSnap Prepaid", version: "1", chainId: 8453 },
        types: {
          SpendAuthorization: [
            { name: "address", type: "address" },
            { name: "tool", type: "string" },
            { name: "maxAmount", type: "uint256" },
            { name: "nonce", type: "bytes32" },
            { name: "validBefore", type: "uint256" },
          ],
        },
        primaryType: "SpendAuthorization",
        message: { address: account.address, tool, maxAmount: maxAmountMicro, nonce, validBefore: BigInt(validBefore) },
      });
      return { authorization: { address: account.address, tool, maxAmount: maxAmountMicro.toString(), nonce, validBefore }, signature };
    },
  };
}

export type Wallet = ReturnType<typeof createWallet>;
