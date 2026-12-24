// x402 signing for the companion, built as a separate file (dist/wallet.mjs)
// and imported only when a wallet is configured and a payment is needed.
// The default start never loads this file, so viem is never loaded either.
//
// Ported from scripts/pay-proxy.mjs: the same EIP-3009 payment and the same
// prepaid SpendAuthorization. The private key stays in this process; only
// signatures are sent.

import { privateKeyToAccount } from "viem/accounts";
import { PAY_ASSET, PAY_CHAIN_ID, PAY_DOMAIN_NAME, PAY_DOMAIN_VERSION, PAY_MAX_VALID_SECONDS, PAY_NETWORK } from "./x402-fixed.js";

/** What to pay: decided by the companion (x402-fixed.ts), not by the server. */
export interface Payment {
  amount: bigint;
  payTo: string;
  validSeconds: number;
}

function randomNonce(): `0x${string}` {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return `0x${Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("")}`;
}

/** The account of a key. The library's error for one out of range says its value: it goes no further than here. */
function accountOf(privateKey: string) {
  try {
    return privateKeyToAccount(privateKey as `0x${string}`);
  } catch {
    throw new Error("The wallet key is not a valid private key.");
  }
}

export function createWallet(privateKey: string) {
  const account = accountOf(privateKey);
  return {
    address: account.address,

    /**
     * EIP-3009 TransferWithAuthorization of `p.amount` USDC on Base to
     * `p.payTo`, valid at most PAY_MAX_VALID_SECONDS. The domain is fixed here.
     */
    async signPayment(p: Payment) {
      const now = Math.floor(Date.now() / 1000);
      const validAfter = String(now - 10);
      const validBefore = String(now + Math.min(Math.max(1, Math.floor(p.validSeconds)), PAY_MAX_VALID_SECONDS));
      const nonce = randomNonce();
      const accepted = {
        scheme: "exact",
        network: PAY_NETWORK,
        amount: p.amount.toString(),
        asset: PAY_ASSET,
        payTo: p.payTo,
        maxTimeoutSeconds: PAY_MAX_VALID_SECONDS,
        extra: { name: PAY_DOMAIN_NAME, version: PAY_DOMAIN_VERSION },
      };
      const signature = await account.signTypedData({
        domain: { name: PAY_DOMAIN_NAME, version: PAY_DOMAIN_VERSION, chainId: PAY_CHAIN_ID, verifyingContract: PAY_ASSET },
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
          to: p.payTo as `0x${string}`,
          value: p.amount,
          validAfter: BigInt(validAfter),
          validBefore: BigInt(validBefore),
          nonce,
        },
      });
      return {
        x402Version: 2,
        accepted,
        payload: {
          signature,
          authorization: { from: account.address, to: p.payTo, value: p.amount.toString(), validAfter, validBefore, nonce },
        },
      };
    },

    /** Prepaid SpendAuthorization (it cannot move on-chain funds). */
    async signSpend(tool: string, maxAmountMicro: bigint) {
      const validBefore = String(Math.floor(Date.now() / 1000) + 300);
      const nonce = randomNonce();
      const signature = await account.signTypedData({
        domain: { name: "ToolSnap Prepaid", version: "1", chainId: PAY_CHAIN_ID },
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
