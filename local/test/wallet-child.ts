// Child process for credentials.ts: the companion's server in process, with
// the wallet ENABLED by the programmatic option (the CLI only enables it for
// the default server), against a fake remote. Loads the real dist/wallet.mjs
// so the parent can watch, through load-spy.mjs, when it comes in.
// argv: <remote url> <root>. Prints one JSON line of results on stdout.
import path from "node:path";
import { depositVia, Payer, usdcToMicro } from "../payments.js";
import { Remote } from "../remote.js";
import { createServer } from "../server.js";
import { TEST_PAY_TO } from "./_remote.js";
import { repo } from "./_support.js";

const [url, root] = process.argv.slice(2);
const remote = new Remote({ url, version: "test", fetch });
const payer = new Payer({
  maxPriceMicro: usdcToMicro("0.10"),
  maxSessionMicro: usdcToMicro("1.00"),
  apiKey: false,
  walletEnabled: true,
  allowedPayTo: [TEST_PAY_TO],
  prepaid: false,
  autoDepositMicro: 0n,
  walletKey: async () => process.env.TEST_WALLET_KEY ?? null,
  walletModule: path.join(repo, "local/dist/wallet.mjs"),
  listPrices: async () => ({ paid: new Map(), free: new Set() }),
  enforcesMaxCharge: async () => false,
  depositCall: depositVia(remote),
  log: (m) => process.stderr.write(`[payer] ${m}\n`),
});
const out: string[] = [];
const s = createServer({ send: (l) => out.push(l), offline: false, remote, payer, roots: [root] });
const call = async (id: number, name: string, args: Record<string, unknown> = {}) => {
  await s.receive(JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } }));
  const r = JSON.parse(out.find((l) => JSON.parse(l).id === id)!);
  return (r.result?.content ?? []).map((c: { text: string }) => c.text).join("\n");
};
const free = await call(1, "fetch_extract", { url: "https://example.com" });
await new Promise((r) => setTimeout(r, 300));
process.stderr.write("MARK free-done\n");
const paid = await call(2, "paid_tool");
const dear = await call(3, "expensive_tool");
process.stdout.write(JSON.stringify({ free, paid, dear }) + "\n");
