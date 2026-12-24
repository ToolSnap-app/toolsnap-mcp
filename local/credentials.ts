// Credentials, in the order of decision 11:
//   1. API key: TOOLSNAP_API_KEY, else ~/.config/toolsnap/api-key.
//   2. x402 wallet (optional): resolved only when a payment is actually
//      needed, and the crypto code is loaded only then (see payments.ts).
//   3. None: free tools work; paid ones return the server's payment notice.
//
// Nothing here ever prints a key: messages name the source, never the value.

import { execFile } from "node:child_process";
import { readFileSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);

const API_KEY_SHAPE = /^sk_(live|test)_[0-9A-Za-z]{20,64}$/;

export interface ApiKey {
  value: string;
  source: string;
}

export function apiKeyFile(home = os.homedir()): string {
  return path.join(home, ".config", "toolsnap", "api-key");
}

export function resolveApiKey(env: NodeJS.ProcessEnv, warn: (msg: string) => void, home = os.homedir()): ApiKey | null {
  const fromEnv = env.TOOLSNAP_API_KEY?.trim();
  if (fromEnv) return checked(fromEnv, "TOOLSNAP_API_KEY", warn);
  const file = apiKeyFile(home);
  let raw: string;
  try {
    raw = readFileSync(file, "utf8").trim();
  } catch {
    return null;
  }
  if (!raw) return null;
  if (process.platform !== "win32") {
    try {
      const mode = statSync(file).mode & 0o777;
      if (mode & 0o077) warn(`${file} can be read by other users (mode ${mode.toString(8)}). Run: chmod 600 ${file}`);
    } catch {
      /* stat failed after a successful read: nothing to add */
    }
  }
  return checked(raw, file, warn);
}

function checked(value: string, source: string, warn: (msg: string) => void): ApiKey | null {
  if (!API_KEY_SHAPE.test(value)) {
    warn(`The API key in ${source} does not look like a ToolSnap key (sk_live_… or sk_test_…); it is not used.`);
    return null;
  }
  return { value, source };
}

// ---------------------------------------------------------------------------
// Wallet key (same sources as scripts/pay-proxy.mjs). Plain file and env
// reads: no crypto here. macOS may ask the person before it gives the keychain
// entry, for as long as they take, so that read never stops this process.
//
// The first source that holds something decides. If that is not a key, or its
// file cannot be read, it says so and stops: the next source may be another
// wallet, which nobody chose.
// ---------------------------------------------------------------------------

/** An entry that needs nobody's permission is given in far less than this. */
const KEYCHAIN_AFTER_LEFT_MS = 1000;

/**
 * `left` is aborted when the client closes its input. If the keychain is being
 * asked at that moment and does not answer at once, it is waiting for a person:
 * the question is withdrawn and this rejects. One that comes later is asked as
 * always: with `printf ... | toolsnap` the input is over before the payment, and
 * whoever wrote it is still there.
 */
export async function resolveWalletKey(env: NodeJS.ProcessEnv, left?: AbortSignal, home = os.homedir()): Promise<string | null> {
  const fromEnv = env.TOOLSNAP_WALLET_KEY?.trim();
  if (fromEnv) return normalizeWalletKey(fromEnv, "TOOLSNAP_WALLET_KEY");
  const file = path.join(home, ".toolsnap", "wallet.key");
  let fromFile = "";
  try {
    fromFile = readFileSync(file, "utf8").trim();
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== "ENOENT" && code !== "ENOTDIR") throw new Error(`The wallet key in ${file} cannot be read (${code}); no wallet is used.`);
    /* not there: try the keychain */
  }
  if (fromFile) return normalizeWalletKey(fromFile, file);
  if (process.platform === "darwin" && env.TOOLSNAP_NO_KEYCHAIN !== "1") {
    const fromKeychain = await askKeychain(left);
    if (fromKeychain) return normalizeWalletKey(fromKeychain, "the macOS keychain (toolsnap-agent-wallet)");
  }
  return null;
}

/** The keychain entry, or "" if there is none or the person says no. */
async function askKeychain(left?: AbortSignal): Promise<string> {
  const asking = run("security", ["find-generic-password", "-s", "toolsnap-agent-wallet", "-a", "default", "-w"], { encoding: "utf8" });
  let withdrawn = false;
  // If the companion exits first (a signal that kills it runs none of this), nobody is asked any more.
  const stop = () => void asking.child.kill();
  let timer: NodeJS.Timeout | undefined;
  const onLeft = () => {
    timer = setTimeout(() => {
      withdrawn = true;
      stop();
    }, KEYCHAIN_AFTER_LEFT_MS);
  };
  process.once("exit", stop);
  left?.addEventListener("abort", onLeft, { once: true });
  let out = "";
  try {
    out = (await asking).stdout.trim();
  } catch {
    /* not in the keychain */
  } finally {
    process.off("exit", stop);
    left?.removeEventListener("abort", onLeft);
    clearTimeout(timer);
  }
  if (withdrawn) throw new Error("The client left while the keychain was asking for the wallet key: it is not asked any more, and nothing is paid.");
  return out;
}

function normalizeWalletKey(k: string, source: string): string {
  const clean = k.startsWith("0x") ? k : `0x${k}`;
  if (!/^0x[0-9a-fA-F]{64}$/.test(clean)) throw new Error(`The wallet key in ${source} is not a 32-byte 0x hex string; no wallet is used.`);
  return clean;
}
