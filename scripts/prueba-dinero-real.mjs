#!/usr/bin/env node
/**
 * Prueba con DINERO REAL del compañero local `toolsnap` contra producción:
 * un depósito x402 de 0,50 USDC en Base (no reembolsable) y una llamada de
 * doc_extract (0,015) pagada con ese saldo.
 *
 * La lanza una persona, en su terminal y con su cartera. Nunca un agente ni el
 * CI: sin un terminal interactivo no pasa de las comprobaciones.
 *
 *   node scripts/prueba-dinero-real.mjs 0xCARTERA            la prueba (pide confirmación)
 *   node scripts/prueba-dinero-real.mjs 0xCARTERA --ensayo   lo mismo sin depositar ni firmar
 *
 * 0xCARTERA es la dirección pública de la cartera que paga. La clave la lee el
 * compañero de donde esté (TOOLSNAP_WALLET_KEY, ~/.toolsnap/wallet.key o el
 * llavero): este guion no la busca, no la lee y no la imprime.
 */
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const PAQUETE = "toolsnap@0.2.0";
const MCP = "https://mcp.toolsnap.app/mcp";
const RPC = "https://mainnet.base.org";
const USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const VAULT = "0x249fF845319484B8ab454817E2d7394b04AE479f";
const DEPOSITO = 500_000n; // micro-USDC
const PRECIO = 15_000n;
const RFC = "https://www.rfc-editor.org/rfc/rfc2324.txt";
const REGISTRO = process.env.PRUEBA_REGISTRO ?? path.join(path.dirname(fileURLToPath(import.meta.url)), "prueba-dinero-real.resultado.json");

/** Motivo para no pagar ahora, o null. Lo quita quien compruebe que ya no pasa. */
const PAUSA = "El RPC público de Base está limitando a producción (23-12-2026): un depósito podría cobrarse y quedar sin abonar.";

const cartera = process.argv.slice(2).find((a) => !a.startsWith("--")) ?? "";
const ensayo = process.argv.includes("--ensayo");

const usdc = (micro) => `${(Number(micro) / 1e6).toFixed(6).replace(".", ",")} USDC`;
const igual = (a, b) => String(a).toLowerCase() === String(b).toLowerCase();
/** Un hash tiene 64 cifras hexadecimales; una firma o los datos de una transacción, más: no se imprimen. */
const limpio = (s) => String(s).replace(/(0x)?[0-9a-fA-F]{65,}/g, "[recortado]");
const di = (s = "") => console.log(limpio(s));
const registro = { fecha: new Date().toISOString(), paquete: PAQUETE, cartera, ensayo, deposito_intentado: false, pasos: [], comprobaciones: [] };
const guarda = () => !ensayo && writeFileSync(REGISTRO, limpio(JSON.stringify(registro, null, 2)) + "\n");

class Parar extends Error {}
const comprueba = (bien, texto) => {
  registro.comprobaciones.push({ bien: !!bien, texto: limpio(texto) });
  di(`  ${bien ? "OK " : "NO "} ${texto}`);
  return !!bien;
};

async function post(url, body) {
  const r = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(30_000),
  });
  const t = await r.text();
  return JSON.parse(t.trimStart().startsWith("{") ? t : t.split("data:").pop());
}
async function saldoEnBase() {
  const r = await post(RPC, { jsonrpc: "2.0", id: 1, method: "eth_call", params: [{ to: USDC, data: "0x70a08231" + cartera.slice(2).toLowerCase().padStart(64, "0") }, "latest"] });
  if (!/^0x[0-9a-f]+$/i.test(r.result ?? "")) throw new Error("no he podido leer el saldo de USDC en Base");
  return BigInt(r.result);
}

/** El compañero publicado en npm, hablado por stdio como lo haría un cliente MCP. */
function arranca() {
  const env = { ...process.env };
  for (const k of ["TOOLSNAP_REMOTE", "TOOLSNAP_PAY_TO", "TOOLSNAP_PREPAID", "TOOLSNAP_AUTO_DEPOSIT_USDC"]) delete env[k];
  // Con una API key el compañero no usa la cartera. Este valor no tiene forma
  // de clave: lo descarta y no llega a abrir ~/.config/toolsnap/api-key.
  env.TOOLSNAP_API_KEY = "sin-api-key-en-esta-prueba";
  env.TOOLSNAP_MAX_SESSION_USDC = "0.60";
  env.TOOLSNAP_MAX_PRICE_USDC = "0.05";
  if (!ensayo) Object.assign(env, { TOOLSNAP_PREPAID: "1", TOOLSNAP_AUTO_DEPOSIT_USDC: "0.50" });
  const hijo = spawn("npx", ["--min-release-age=0", "-y", PAQUETE], { cwd: mkdtempSync(path.join(tmpdir(), "toolsnap-prueba-")), env, stdio: ["pipe", "pipe", "pipe"] });
  const espera = new Map();
  const cierra = (motivo) => {
    for (const f of espera.values()) f({ caido: motivo });
    espera.clear();
  };
  hijo.on("error", (e) => cierra(e.message));
  hijo.on("exit", (c) => cierra(`el compañero ha terminado (código ${c})`));
  hijo.stdin.on("error", () => {});
  createInterface({ input: hijo.stderr }).on("line", (l) => {
    if (!l.trim() || l.startsWith("npm notice")) return;
    registro.pasos.push({ aviso: limpio(l) });
    di(`     aviso: ${l}`);
  });
  createInterface({ input: hijo.stdout }).on("line", (l) => {
    let m;
    try {
      m = JSON.parse(l);
    } catch {
      return;
    }
    espera.get(m.id)?.(m);
  });
  let n = 0;
  const pide = (method, params, seg) =>
    new Promise((listo) => {
      const id = ++n;
      const t = setTimeout(() => listo({ caido: `sin respuesta en ${seg} s` }), seg * 1000);
      espera.set(id, (m) => {
        clearTimeout(t);
        espera.delete(id);
        listo(m);
      });
      hijo.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });
  return {
    pide,
    avisa: (method) => hijo.stdin.write(JSON.stringify({ jsonrpc: "2.0", method }) + "\n"),
    async tool(name, args) {
      const r = await pide("tools/call", { name, arguments: args }, 180);
      const texto = r.caido ?? r.error?.message ?? (r.result?.content ?? []).map((c) => c.text ?? "").join("\n");
      const pago = r.result?._meta?.["x402/payment-response"];
      const out = { fallo: !!(r.caido || r.error || r.result?.isError), caido: !!r.caido, texto: limpio(texto), pago };
      registro.pasos.push({ tool: name, args, ...out });
      guarda();
      return out;
    },
    cierra() {
      hijo.stdin.end();
      setTimeout(() => hijo.kill(), 5000).unref();
    },
  };
}
const json = (t) => {
  try {
    return JSON.parse(t.slice(t.indexOf("{"), t.lastIndexOf("}") + 1));
  } catch {
    return {};
  }
};

async function main() {
  if (!/^0x[0-9a-fA-F]{40}$/.test(cartera)) throw new Parar("Falta la dirección pública de la cartera (0x y 40 cifras). Nunca la clave.");
  if (PAUSA && !ensayo) throw new Parar(`Prueba en pausa. ${PAUSA} No se ha pagado nada.`);
  if (!ensayo && existsSync(REGISTRO) && JSON.parse(readFileSync(REGISTRO, "utf8")).deposito_intentado) {
    throw new Parar(`Esta prueba ya firmó un depósito. No deposito dos veces. El resultado está en ${REGISTRO}`);
  }

  di("\n1. Antes de pagar (solo lectura)");
  const aviso = await post(MCP, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "account_deposit", arguments: {} } });
  const a = aviso.error?.data?.accepts?.[0] ?? {};
  const enBase = await saldoEnBase();
  const bien = [
    comprueba(igual(a.payTo, VAULT), `el servidor pide pagar a ${a.payTo}, el vault de la empresa`),
    comprueba(a.network === "eip155:8453" && igual(a.asset, USDC) && a.amount === String(DEPOSITO), `depósito mínimo de ${usdc(a.amount ?? 0)} en Base`),
    comprueba(enBase >= DEPOSITO, `la cartera ${cartera} tiene ${usdc(enBase)} en Base y hacen falta ${usdc(DEPOSITO)}`),
  ].every(Boolean);
  if (!bien && !ensayo) throw new Parar("No cumple lo de arriba. No se ha firmado ni pagado nada.");

  if (!ensayo) {
    if (!process.stdin.isTTY) throw new Parar("Hace falta una persona en un terminal para confirmar. No se ha pagado nada.");
    di(`\nVan a salir ${usdc(DEPOSITO)} de la cartera que tenga configurada el compañero, que tiene que ser\n${cartera}, hacia ${VAULT}.\nNo es reembolsable: queda como saldo para tools de pago de ToolSnap.`);
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    const si = await new Promise((r) => {
      rl.on("close", () => r("")); // Ctrl+D
      rl.question("Escribe DEPOSITAR para seguir: ", r);
    });
    rl.close();
    if (si.trim() !== "DEPOSITAR") throw new Parar("Cancelado. No se ha pagado nada.");
  }

  di(`\n2. Compañero ${PAQUETE}${ensayo ? " (ensayo: sin depósito)" : ""}`);
  const c = arranca();
  try {
    const ini = await c.pide("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "prueba-dinero-real", version: "1" } }, 180);
    if (!ini.result) throw new Parar(`El compañero no arranca: ${ini.caido ?? ini.error?.message}. No se ha pagado nada.`);
    c.avisa("notifications/initialized");
    comprueba(PAQUETE.endsWith(`@${ini.result.serverInfo?.version}`), `versión ${ini.result.serverInfo?.version}`);
    const saldo = async () => {
      const r = json((await c.tool("account_balance", { address: cartera })).texto);
      return /^\d+$/.test(r.balance_micro_usdc ?? "") ? BigInt(r.balance_micro_usdc) : null;
    };

    di("\n3. account_balance");
    const antes = await saldo();
    if (antes === null) throw new Parar("ToolSnap no ha dado el saldo. No se ha pagado nada.");
    di(`     saldo en ToolSnap: ${usdc(antes)}`);
    if (antes > 0n && !ensayo) throw new Parar("Esta cartera ya tiene saldo en ToolSnap: puede que la prueba ya se hiciera. No se ha pagado nada.");

    di("\n4. account_deposit");
    registro.deposito_intentado = !ensayo; // antes de llamar: si algo se corta aquí, no se repite
    guarda();
    const dep = await c.tool("account_deposit", {});
    const d = json(dep.texto);
    if (dep.fallo || dep.pago?.success !== true) {
      di(`     ${dep.texto}`);
      // Solo estas dos respuestas dicen que no se firmó nada; cualquier otra se trata como dinero en el aire.
      const rechazado = /Not deposited: /.test(dep.texto);
      if (dep.fallo && !dep.caido && (rechazado || /^Deposit required\.?$/.test(dep.texto))) {
        registro.deposito_intentado = false;
        guarda();
        throw new Parar(ensayo ? "Fin del ensayo: el servidor pide el depósito y no se ha firmado nada." : rechazado ? "El compañero no ha querido depositar. No se ha pagado nada." : "El compañero no ha encontrado ninguna cartera. No se ha pagado nada.");
      }
      di(`     saldo en ToolSnap: ${usdc((await saldo()) ?? 0n)}`);
      throw new Parar("El depósito no está confirmado.");
    }
    di(`     transacción: ${dep.pago.transaction}`);
    comprueba(igual(d.address, cartera), `ha pagado la cartera indicada (${d.address})`);
    comprueba(d.deposited_usdc === "0.500000", `abonado: ${d.deposited_usdc} USDC`);

    di("\n5. account_balance");
    const tras = await saldo();
    comprueba(tras === antes + DEPOSITO, `saldo en ToolSnap: ${tras === null ? "no lo ha dado" : usdc(tras)}`);

    di("\n6. doc_extract con el RFC 2324");
    const doc = await c.tool("doc_extract", { url: RFC, schema: { status_418: { type: "string", description: "Status code 418 with its reason phrase, exactly as written" } } });
    const x = json(doc.texto);
    if (doc.fallo) di(`     ${doc.texto}`);
    comprueba(/teapot/i.test(x.fields?.status_418 ?? ""), `valor: ${x.fields?.status_418}`);
    comprueba(x.pages?.status_418 === 3, `página: ${x.pages?.status_418} (tiene que ser la 3)`);
    comprueba(x.pages_verified?.status_418 === true, `pages_verified: ${x.pages_verified?.status_418}`);
    di(`     cobrado según el servidor: ${doc.pago?.charged_usdc ?? "no lo dice"}`);

    di("\n7. account_balance");
    const fin = await saldo();
    comprueba(fin === antes + DEPOSITO - PRECIO, `saldo final: ${fin === null ? "no lo ha dado" : usdc(fin)} (tiene que ser ${usdc(antes + DEPOSITO - PRECIO)})`);
    let ahora = await saldoEnBase();
    for (let i = 0; i < 3 && ahora === enBase; i++) {
      await new Promise((r) => setTimeout(r, 3000)); // un nodo público puede ir unos segundos por detrás
      ahora = await saldoEnBase();
    }
    comprueba(enBase - ahora === DEPOSITO, `han salido de la cartera ${usdc(enBase - ahora)}`);
  } finally {
    c.cierra();
  }
  const mal = registro.comprobaciones.filter((k) => !k.bien).length;
  di(`\n${mal ? `${mal} cosas no cuadran (las marcadas con NO).` : "Todo cuadra."} Dile a la sesión de Claude que ya está; el resultado queda en\n${REGISTRO}`);
  return mal ? 1 : 0;
}

main()
  .catch((e) => {
    registro.parada = limpio(e.message);
    di(`\n${e instanceof Parar ? "" : "Error: "}${e.message}`);
    if (registro.deposito_intentado) di("El depósito se llegó a pedir: el dinero puede haber salido. NO lo repitas y avisa a la sesión de Claude.");
    else if (!(e instanceof Parar)) di("No se ha pagado nada.");
    return ensayo && e.message.startsWith("Fin del ensayo") ? 0 : 1;
  })
  .then((codigo) => {
    if (registro.pasos.length) guarda();
    process.exitCode = codigo;
  });
