// Child process for cancel-payment.ts: the companion's server over stdio, with
// the wallet ENABLED by the programmatic option (the CLI only enables it for
// the default server). Its key is read as execFileSync("security") reads the
// keychain: the whole process stops until the person answers, here until a
// file exists. Loads the real dist/wallet.mjs, with a throwaway key.
// argv: <remote url> <rail> <file to wait for> <root>.
import { existsSync, writeSync } from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline";
import { depositVia, Payer, usdcToMicro } from "../payments.js";
import { Remote } from "../remote.js";
import { createServer } from "../server.js";
import { TEST_PAY_TO } from "./_remote.js";
import { repo } from "./_support.js";

const [url, rail, allowed, root] = process.argv.slice(2);
const remote = new Remote({ url, version: "test", fetch });
const payer = new Payer({
  maxPriceMicro: usdcToMicro("0.10"),
  maxSessionMicro: usdcToMicro("1.00"),
  apiKey: false,
  walletEnabled: true,
  allowedPayTo: [TEST_PAY_TO],
  prepaid: rail === "prepaid",
  autoDepositMicro: 0n,
  walletKey: () => {
    writeSync(2, "ASKING\n");
    const cell = new Int32Array(new SharedArrayBuffer(4));
    while (!existsSync(allowed)) Atomics.wait(cell, 0, 0, 10);
    return "0x" + "4".repeat(64);
  },
  walletModule: path.join(repo, "local/dist/wallet.mjs"),
  listPrices: async () => ({ paid: new Map([["paid_tool", 10_000n]]), free: new Set() }),
  enforcesMaxCharge: async () => false,
  log: () => {},
});
payer.depositCall = depositVia(remote);
const server = createServer({ send: (l) => process.stdout.write(l + "\n"), offline: false, remote, payer, roots: [root] });
const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => void server.receive(line));
rl.on("close", () => void server.idle().then(() => (writeSync(2, `SPENT ${payer.spentMicro}\n`), process.exit(0))));
