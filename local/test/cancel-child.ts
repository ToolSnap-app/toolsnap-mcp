// Child process for cancel-payment.ts: the companion's server over stdio, with
// the wallet ENABLED by the programmatic option (the CLI only enables it for
// the default server). Its key is resolved as the companion does, always as on
// macOS: the parent gives an environment whose `security` is its own (no other
// is in PATH, so the real keychain is never asked), or the key itself.
// argv: <remote url> <rail> <root> <wallet module>.
import { writeSync } from "node:fs";
import { createInterface } from "node:readline";
import { resolveWalletKey } from "../credentials.js";
import { depositVia, Payer, usdcToMicro } from "../payments.js";
import { Remote } from "../remote.js";
import { createServer } from "../server.js";
import { TEST_PAY_TO } from "./_remote.js";

if (process.platform !== "win32") Object.defineProperty(process, "platform", { value: "darwin" });
const [url, rail, root, walletModule] = process.argv.slice(2);
const remote = new Remote({ url, version: "test", fetch });
const payer = new Payer({
  maxPriceMicro: usdcToMicro("0.10"),
  maxSessionMicro: usdcToMicro("1.00"),
  apiKey: false,
  walletEnabled: true,
  allowedPayTo: [TEST_PAY_TO],
  prepaid: rail === "prepaid",
  autoDepositMicro: 0n,
  walletKey: (left) => resolveWalletKey(process.env, left),
  walletModule,
  listPrices: async () => ({ paid: new Map([["paid_tool", 10_000n]]), free: new Set() }),
  enforcesMaxCharge: async () => false,
  depositCall: depositVia(remote),
  log: (m) => process.stderr.write(`[payer] ${m}\n`),
});
const server = createServer({ send: (l) => process.stdout.write(l + "\n"), offline: false, remote, payer, roots: [root] });
const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => void server.receive(line));
rl.on("close", () => void server.end().then(() => (writeSync(2, `SPENT ${payer.spentMicro}\n`), process.exit(0))));
