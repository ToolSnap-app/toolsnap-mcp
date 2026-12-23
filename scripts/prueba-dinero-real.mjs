#!/usr/bin/env node
/**
 * Pruebas con DINERO REAL del compañero local `toolsnap` contra producción,
 * en USDC sobre Base:
 *   - sin opción: un depósito x402 de 0,50 (no reembolsable) y una llamada de
 *     doc_extract (0,015) pagada con ese saldo.
 *   - --llamada: un pago x402 por llamada de 0,02 (json_query_xl) y una segunda
 *     llamada igual, que el tope de la sesión tiene que frenar sin firmarla.
 *
 * La lanza una persona, en su terminal y con su cartera. Nunca un agente ni el
 * CI: sin un terminal interactivo no pasa de las comprobaciones.
 *
 *   node scripts/prueba-dinero-real.mjs 0xCARTERA             el depósito (pide confirmación)
 *   node scripts/prueba-dinero-real.mjs 0xCARTERA --llamada   el pago por llamada (pide confirmación)
 *   Con --ensayo, cualquiera de las dos sin pagar ni firmar nada.
 *
 * 0xCARTERA es la dirección pública de la cartera que paga. La clave la lee el
 * compañero de donde esté (TOOLSNAP_WALLET_KEY, ~/.toolsnap/wallet.key o el
 * llavero): este guion no la busca, no la lee y no la imprime.
 *
 * Para otra versión del compañero: cambia PAQUETE, y la versión de CONSULTA con
 * su SHASUM (`npm view toolsnap@X.Y.Z dist.shasum`). Cada prueba se niega a
 * repetirse mientras exista su fichero de resultado, y la del depósito, también
 * si la cartera ya tiene saldo en ToolSnap.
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
/** El shasum de toolsnap@0.2.0 en npm: público y no cambia, así que se sabe qué tiene que devolver la llamada pagada. */
const CONSULTA = { url: "https://registry.npmjs.org/toolsnap/0.2.0", query: "$.dist.shasum" };
const SHASUM = "2891691ea5456cb49db8f3b0adddc0043500903a";

const cartera = process.argv.slice(2).find((a) => !a.startsWith("--")) ?? "";
const ensayo = process.argv.includes("--ensayo");
const llamada = process.argv.includes("--llamada");
const REGISTRO = process.env.PRUEBA_REGISTRO ?? path.join(path.dirname(fileURLToPath(import.meta.url)), `prueba-dinero-real${llamada ? ".llamada" : ""}.resultado.json`);
/** En el registro: ya se pidió pagar, así que no se repite. */
const INTENTADO = llamada ? "pago_intentado" : "deposito_intentado";
const PRUEBA = llamada
  ? {
      tool: "json_query_xl",
      args: CONSULTA,
      importe: 20_000n,
      palabra: "PAGAR",
      aviso: "Después se repite la llamada para ver que el tope de la sesión (0,02) la frena. Si el tope fallara, saldrían otros 0,02.",
      // Sin prepago el compañero firma en cuanto le piden pagar. En el ensayo, un
      // tope por debajo del precio lo impide antes de que llegue a leer la clave.
      env: ensayo ? { TOOLSNAP_MAX_PRICE_USDC: "0.000001", TOOLSNAP_MAX_SESSION_USDC: "0.000001" } : { TOOLSNAP_MAX_PRICE_USDC: "0.02", TOOLSNAP_MAX_SESSION_USDC: "0.02" },
    }
  : {
      tool: "account_deposit",
      args: {},
      importe: DEPOSITO,
      palabra: "DEPOSITAR",
      aviso: "No es reembolsable: queda como saldo para tools de pago de ToolSnap.",
      env: { TOOLSNAP_MAX_PRICE_USDC: "0.05", TOOLSNAP_MAX_SESSION_USDC: "0.60", ...(ensayo ? {} : { TOOLSNAP_PREPAID: "1", TOOLSNAP_AUTO_DEPOSIT_USDC: "0.50" }) },
    };

const usdc = (micro) => `${(Number(micro) / 1e6).toFixed(6).replace(".", ",")} USDC`;
const igual = (a, b) => String(a).toLowerCase() === String(b).toLowerCase();
/** Un hash tiene 64 cifras hexadecimales; una firma o los datos de una transacción, más: no se imprimen. */
const limpio = (s) => String(s).replace(/(0x)?[0-9a-fA-F]{65,}/g, "[recortado]");
const di = (s = "") => console.log(limpio(s));
const registro = { fecha: new Date().toISOString(), paquete: PAQUETE, cartera, ensayo, [INTENTADO]: false, pasos: [], comprobaciones: [] };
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
  Object.assign(env, PRUEBA.env);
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
      const partes = (r.result?.content ?? []).map((c) => c.text ?? "");
      const texto = r.caido ?? r.error?.message ?? partes.join("\n");
      const pago = r.result?._meta?.["x402/payment-response"];
      // El servidor solo lo dice al contestar a una petición que no lleva pago.
      const sinPago = r.result?.structuredContent?.extensions?.no_payment_method === true;
      const out = { fallo: !!(r.caido || r.error || r.result?.isError), caido: !!r.caido, sinPago, texto: limpio(texto), final: limpio(partes.at(-1) ?? texto), pago };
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
  if (!ensayo && existsSync(REGISTRO) && JSON.parse(readFileSync(REGISTRO, "utf8"))[INTENTADO]) {
    throw new Parar(`Esta prueba ya firmó un pago. No pago dos veces. El resultado está en ${REGISTRO}`);
  }

  di("\n1. Antes de pagar (solo lectura)");
  const aviso = await post(MCP, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: PRUEBA.tool, arguments: PRUEBA.args } });
  const a = (aviso.error?.data ?? aviso.result?.structuredContent)?.accepts?.[0] ?? {};
  const enBase = await saldoEnBase();
  const bien = [
    comprueba(igual(a.payTo, VAULT), `el servidor pide pagar a ${a.payTo}, el vault de la empresa`),
    comprueba(a.network === "eip155:8453" && igual(a.asset, USDC) && a.amount === String(PRUEBA.importe), `${llamada ? `precio de ${PRUEBA.tool}:` : "depósito mínimo de"} ${usdc(a.amount ?? 0)} en Base`),
    comprueba(enBase >= PRUEBA.importe, `la cartera ${cartera} tiene ${usdc(enBase)} en Base y hacen falta ${usdc(PRUEBA.importe)}`),
  ].every(Boolean);
  if (!bien && !ensayo) throw new Parar("No cumple lo de arriba. No se ha firmado ni pagado nada.");

  if (!ensayo) {
    if (!process.stdin.isTTY) throw new Parar("Hace falta una persona en un terminal para confirmar. No se ha pagado nada.");
    di(`\nVan a salir ${usdc(PRUEBA.importe)} de la cartera que tenga configurada el compañero, que tiene que ser\n${cartera}, hacia ${VAULT}.\n${PRUEBA.aviso}`);
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    const si = await new Promise((r) => {
      rl.on("close", () => r("")); // Ctrl+D
      rl.question(`Escribe ${PRUEBA.palabra} para seguir: `, r);
    });
    rl.close();
    if (si.trim() !== PRUEBA.palabra) throw new Parar("Cancelado. No se ha pagado nada.");
  }

  di(`\n2. Compañero ${PAQUETE}${ensayo ? " (ensayo: sin pagar)" : ""}`);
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
    if (llamada) return await pagoPorLlamada(c, saldo, antes, enBase);
    if (antes > 0n && !ensayo) throw new Parar("Esta cartera ya tiene saldo en ToolSnap: puede que la prueba ya se hiciera. No se ha pagado nada.");

    di("\n4. account_deposit");
    registro[INTENTADO] = !ensayo; // antes de llamar: si algo se corta aquí, no se repite
    guarda();
    const dep = await c.tool("account_deposit", {});
    const d = json(dep.texto);
    if (dep.fallo || dep.pago?.success !== true) {
      di(`     ${dep.texto}`);
      // Solo estas dos respuestas dicen que no se firmó nada; cualquier otra se trata como dinero en el aire.
      const rechazado = /Not deposited: /.test(dep.texto);
      if (dep.fallo && !dep.caido && (rechazado || /^Deposit required\.?$/.test(dep.texto))) {
        registro[INTENTADO] = false;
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
    await compruebaSalida(enBase);
  } finally {
    c.cierra();
  }
  return resumen();
}

/** Un pago x402 por llamada, y otra llamada que el tope de la sesión frena. */
async function pagoPorLlamada(c, saldo, antes, enBase) {
  di(`\n4. ${PRUEBA.tool}, pagada en esta llamada`);
  registro[INTENTADO] = !ensayo; // antes de llamar: si algo se corta aquí, no se repite
  guarda();
  const una = await c.tool(PRUEBA.tool, PRUEBA.args);
  if (una.fallo || una.pago?.success !== true) {
    di(`     ${una.final}`);
    if (una.sinPago) {
      registro[INTENTADO] = false;
      guarda();
      throw new Parar(ensayo ? "Fin del ensayo: el servidor pide el pago y no se ha firmado nada." : /Not paid: /.test(una.final) ? "El compañero no ha querido pagar. No se ha pagado nada." : "El compañero no ha encontrado ninguna cartera. No se ha pagado nada.");
    }
    throw new Parar("El pago no está confirmado.");
  }
  di(`     transacción: ${una.pago.transaction}${una.pago.pending ? " (enviada, sin confirmar todavía)" : ""}`);
  comprueba(igual(una.pago.payer, cartera), `ha pagado la cartera indicada (${una.pago.payer})`);
  comprueba(una.texto.trim() === JSON.stringify(SHASUM), `resultado: ${una.texto.trim()} (el shasum de ${PAQUETE})`);

  di("\n5. La misma llamada otra vez, por encima del tope de la sesión");
  const dos = await c.tool(PRUEBA.tool, PRUEBA.args);
  di(`     ${dos.final}`);
  comprueba(dos.sinPago && /^Not paid: .*TOOLSNAP_MAX_SESSION_USDC=0\.02\b/.test(dos.final), "el compañero la frena y no firma nada");

  di("\n6. account_balance");
  const fin = await saldo();
  comprueba(fin === antes, `saldo en ToolSnap: ${fin === null ? "no lo ha dado" : usdc(fin)} (no tiene que cambiar)`);
  await compruebaSalida(enBase);
  return resumen();
}

async function compruebaSalida(enBase) {
  let ahora = await saldoEnBase();
  for (let i = 0; i < 3 && ahora === enBase; i++) {
    await new Promise((r) => setTimeout(r, 3000)); // un nodo público puede ir unos segundos por detrás
    ahora = await saldoEnBase();
  }
  comprueba(enBase - ahora === PRUEBA.importe, `han salido de la cartera ${usdc(enBase - ahora)}`);
}

function resumen() {
  const mal = registro.comprobaciones.filter((k) => !k.bien).length;
  di(`\n${mal ? `${mal} cosas no cuadran (las marcadas con NO).` : "Todo cuadra."} Dile a la sesión de Claude que ya está; el resultado queda en\n${REGISTRO}`);
  return mal ? 1 : 0;
}

main()
  .catch((e) => {
    registro.parada = limpio(e.message);
    di(`\n${e instanceof Parar ? "" : "Error: "}${e.message}`);
    if (registro[INTENTADO]) di("El pago se llegó a pedir: el dinero puede haber salido. NO lo repitas y avisa a la sesión de Claude.");
    else if (!(e instanceof Parar)) di("No se ha pagado nada.");
    return ensayo && e.message.startsWith("Fin del ensayo") ? 0 : 1;
  })
  .then((codigo) => {
    if (registro.pasos.length) guarda();
    process.exitCode = codigo;
  });
