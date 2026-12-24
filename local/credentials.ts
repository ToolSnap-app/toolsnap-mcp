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
// ---------------------------------------------------------------------------

export async function resolveWalletKey(env: NodeJS.ProcessEnv, home = os.homedir()): Promise<string | null> {
  const fromEnv = env.TOOLSNAP_WALLET_KEY?.trim();
  if (fromEnv) return normalizeWalletKey(fromEnv);
  try {
    const fromFile = readFileSync(path.join(home, ".toolsnap", "wallet.key"), "utf8").trim();
    if (fromFile) return normalizeWalletKey(fromFile);
  } catch {
    /* not there: try the keychain */
  }
  if (process.platform === "darwin" && env.TOOLSNAP_NO_KEYCHAIN !== "1") {
    try {
      const asking = run("security", ["find-generic-password", "-s", "toolsnap-agent-wallet", "-a", "default", "-w"], { encoding: "utf8" });
      // If the companion ends first (its client left), nobody is asked any more.
      const stop = () => void asking.child.kill();
      process.once("exit", stop);
      const { stdout } = await asking.finally(() => process.off("exit", stop));
      const out = stdout.trim();
      if (out) return normalizeWalletKey(out);
    } catch {
      /* not in the keychain */
    }
  }
  return null;
}

function normalizeWalletKey(k: string): string {
  const clean = k.startsWith("0x") ? k : `0x${k}`;
  if (!/^0x[0-9a-fA-F]{64}$/.test(clean)) throw new Error("The wallet key is not a 32-byte 0x hex string.");
  return clean;
}
