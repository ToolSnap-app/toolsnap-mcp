/**
 * Wallets we neither charge nor serve: those on a sanctions list.
 *
 * verifyPayment reads both lists for the payer (whose signature it has already
 * checked) in the multicall that reads its balance, so before any tool runs and
 * with no extra request:
 *  - The Chainalysis sanctions oracle. Its address on Base is in Chainalysis'
 *    own documentation (go.chainalysis.com/chainalysis-oracle-docs.html), which
 *    says since October 2026 that it is no longer maintained: last updated on
 *    2026-03-18, and no new wallet will be added to it.
 *  - USDC's own blacklist, which Circle keeps up to date. On 2026-12-24 it had
 *    all 127 wallets of the OFAC list; the oracle, 82.
 *
 * The oracle not answering is not a "no": see `screened` in VerifyResult.
 */
import { parseAbi, type Address } from "viem";

export const SANCTIONS_ORACLE: Address = "0x3A91A31cB3dC49b4db9Ce721F50a9D076c8D739B";
export const SANCTIONS_ORACLE_ABI = parseAbi(["function isSanctioned(address addr) view returns (bool)"]);
export const USDC_BLACKLIST_ABI = parseAbi(["function isBlacklisted(address account) view returns (bool)"]);

/** What the payer reads. True of every case, and it says nothing about why. */
export const WALLET_REFUSED = "This wallet cannot be used to pay here. Nothing ran and nothing was charged.";

/** How our log words it. A 402_rejected that starts with this does not page: there is nothing to do about it. */
export const WALLET_REFUSED_LOG = "wallet_refused";
/** The other two refusals, which do page (error-alerts.ts): nobody could check the payer, and CDP said no without a verdict. */
export const WALLET_UNCHECKED_LOG = "wallet_unchecked: the sanctions oracle on Base did not answer, and CDP does not vouch for the payer";
export const CDP_REFUSED_LOG = "cdp_refused";
