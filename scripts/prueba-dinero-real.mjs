#!/usr/bin/env node
/**
 * Pruebas con DINERO REAL del compañero local `toolsnap` contra producción,
 * en USDC sobre Base:
 *   - sin opción: un depósito x402 de 0,50 (no reembolsable) y una llamada de
 *     doc_extract (0,015) pagada con ese saldo.
 *   - --otro-deposito: un segundo depósito de 0,50, aunque la cartera ya tenga
 *     saldo, sin ninguna llamada pagada después. Para probar el cobro del
 *     relayer cuando cambia.
 *   - --llamada: un pago x402 por llamada de 0,02 (json_query_xl) y una segunda
 *     llamada igual, que el tope de la sesión tiene que frenar sin firmarla.
 *   - --otra-llamada: lo mismo otra vez, con su propio fichero de resultado.
 *     Para probar los cobros por Coinbase (CDP) cuando cambian. Si cobra
 *     nuestro relayer, el pago vale pero la prueba no.
 *
 * La lanza una persona, en su terminal y con su cartera. Nunca un agente ni el
 * CI: sin un terminal interactivo no pasa de las comprobaciones.
 *
 *   node scripts/prueba-dinero-real.mjs 0xCARTERA             el depósito (pide confirmación)
 *   node scripts/prueba-dinero-real.mjs 0xCARTERA --llamada   el pago por llamada (pide confirmación)
 *   node scripts/prueba-dinero-real.mjs 0xCARTERA --otro-deposito   el segundo depósito (pide confirmación)
 *   node scripts/prueba-dinero-real.mjs 0xCARTERA --otra-llamada   el segundo pago por llamada (pide confirmación)
 *   Con --ensayo, cualquiera de ellas sin pagar ni firmar nada.
 *
 * 0xCARTERA es la dirección pública de la cartera que paga. La clave la lee el
 * compañero de donde esté (TOOLSNAP_WALLET_KEY, ~/.toolsnap/wallet.key o el
 * llavero): este guion no la busca, no la lee y no la imprime.
 *
 * Después busca el pago en Base por su cuenta: si el servidor no lo
 * confirma, el compañero no enseña ni la transacción ni el nonce. Si el servidor
 * dice que lo ha rechazado antes de cobrar, solo se da por bueno cuando Base y
 * el saldo lo confirman, y no deja repetir hasta que caduca lo firmado.
 *
 * Para otra versión del compañero: cambia PAQUETE, y la versión de CONSULTA con
 * su SHASUM (`npm view toolsnap@X.Y.Z dist.shasum`). Cada prueba se niega a
 * repetirse mientras exista su fichero de resultado. Desde otra copia del
 * repositorio ese fichero no está, así que el saldo en ToolSnap también frena:
 * el primer depósito no se hace si hay alguno, ni el segundo si ya llega a 0,50.
 */
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const PAQUETE = "toolsnap@0.2.0";
const MCP = "https://mcp.toolsnap.app/mcp";
/** Para leer la cadena aparte del servidor: el primero no es ninguno de los que usa él. */
const RPCS = ["https://mainnet.base.org", "https://base.gateway.tenderly.co", "https://base-rpc.publicnode.com"];
const USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const VAULT = "0x249fF845319484B8ab454817E2d7394b04AE479f";
/** RELAYER_ADDRESS en wrangler.jsonc: el que cobra todos los depósitos. */
const RELAYER = "0xd5F96b537A05f196091502bCde038C572f88efba";
const TRANSFER = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
const AUTHORIZATION_USED = "0x98de503528ee59b575ef0c0a2576a82497bfc029a5685b209e9ec333479b10a5";
/** «cdp_facil»: la marca que deja Coinbase al final de los datos de las transacciones que envía. */
const MARCA_CDP = Buffer.from("cdp_facil").toString("hex");
/** Segundos que vale, como mucho, lo que firma el compañero. En una llamada, lo que pida el servidor. */
const VALIDEZ = 600;
const DEPOSITO = 500_000n; // micro-USDC
const PRECIO = 15_000n;
const RFC = "https://www.rfc-editor.org/rfc/rfc2324.txt";
/** El shasum de toolsnap@0.2.0 en npm: público y no cambia, así que se sabe qué tiene que devolver la llamada pagada. */
const CONSULTA = { url: "https://registry.npmjs.org/toolsnap/0.2.0", query: "$.dist.shasum" };
const SHASUM = "2891691ea5456cb49db8f3b0adddc0043500903a";

const opciones = process.argv.slice(2).filter((a) => a.startsWith("--"));
const cartera = process.argv.slice(2).find((a) => !a.startsWith("--")) ?? "";
const ensayo = opciones.includes("--ensayo");
const otra = opciones.includes("--otra-llamada");
const llamada = otra || opciones.includes("--llamada");
const otro = opciones.includes("--otro-deposito");
const REGISTRO = process.env.PRUEBA_REGISTRO ?? path.join(path.dirname(fileURLToPath(import.meta.url)), `prueba-dinero-real${otra ? ".otra-llamada" : llamada ? ".llamada" : otro ? ".otro-deposito" : ""}.resultado.json`);
/** En el registro: ya se pidió pagar, así que no se repite. */
const INTENTADO = llamada ? "pago_intentado" : "deposito_intentado";
const PRUEBA = llamada
  ? {
      tool: "json_query_xl",
      args: CONSULTA,
      importe: 20_000n,
      palabra: "PAGAR",
      aviso: (enBase) => `Después se repite la llamada para ver que el tope de la sesión (0,02) la frena. ${enBase >= 40_000n ? "Si el tope fallara, saldrían otros 0,02." : "Aunque el tope fallara, en la cartera no queda para otra."}`,
      // Sin prepago el compañero firma en cuanto le piden pagar. En el ensayo, un
      // tope por debajo del precio lo impide antes de que llegue a leer la clave.
      env: ensayo ? { TOOLSNAP_MAX_PRICE_USDC: "0.000001", TOOLSNAP_MAX_SESSION_USDC: "0.000001" } : { TOOLSNAP_MAX_PRICE_USDC: "0.02", TOOLSNAP_MAX_SESSION_USDC: "0.02" },
    }
  : {
      tool: "account_deposit",
      args: {},
      importe: DEPOSITO,
      palabra: "DEPOSITAR",
      aviso: () => `No es reembolsable: queda como saldo para tools de pago de ToolSnap.${otro ? "\nEl compañero dirá «prepaid balance empty»: es su frase fija, aunque haya saldo." : ""}`,
      // El segundo depósito no paga nada más: el tope de la sesión es su importe.
      env: { TOOLSNAP_MAX_PRICE_USDC: "0.05", TOOLSNAP_MAX_SESSION_USDC: otro ? "0.50" : "0.60", ...(ensayo ? {} : { TOOLSNAP_PREPAID: "1", TOOLSNAP_AUTO_DEPOSIT_USDC: "0.50" }) },
    };

const usdc = (micro) => `${(Number(micro) / 1e6).toFixed(6).replace(".", ",")} USDC`;
const hora = (f) => new Date(f).toLocaleTimeString("es-ES");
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

async function post(url, body, seg = 30) {
  const r = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(seg * 1000),
  });
  const t = await r.text();
  return JSON.parse(t.trimStart().startsWith("{") ? t : t.split("data:").pop());
}
let nodo = "";
async function rpc(method, params) {
  let fallo;
  for (const url of RPCS) {
    try {
      const r = await post(url, { jsonrpc: "2.0", id: 1, method, params }, 10);
      if (r.error || r.result === undefined) throw new Error(r.error?.message ?? "respuesta vacía");
      nodo = new URL(url).hostname;
      return r.result;
    } catch (e) {
      fallo = e;
    }
  }
  throw new Error(`no he podido leer Base (${method}): ${fallo.message}`);
}
const relleno = (dir) => dir.slice(2).toLowerCase().padStart(64, "0");
const saldoEnBase = async () => BigInt(await rpc("eth_call", [{ to: USDC, data: "0x70a08231" + relleno(cartera) }, "latest"]));
const pausa = (seg) => new Promise((r) => setTimeout(r, seg * 1000));

/** Lo que ha salido de la cartera desde un bloque, según la cadena. Espera a que aparezca algo, o null si no se puede leer. */
async function salidasDesde(bloque, esperaSeg) {
  let visto = null;
  for (const fin = Date.now() + esperaSeg * 1000; ; await pausa(esperaSeg > 60 ? 5 : 3)) {
    try {
      const logs = await rpc("eth_getLogs", [{ address: USDC, fromBlock: bloque, toBlock: "latest", topics: [TRANSFER, "0x" + relleno(cartera)] }]);
      const salidas = [];
      for (const l of logs) {
        const recibo = await rpc("eth_getTransactionReceipt", [l.transactionHash]);
        if (!recibo) throw new Error("el recibo no ha llegado a este nodo");
        const b = await rpc("eth_getBlockByNumber", [recibo.blockNumber, false]);
        const tx = igual(recibo.from, RELAYER) ? null : await rpc("eth_getTransactionByHash", [l.transactionHash]);
        const usada = recibo.logs.find((x) => igual(x.address, USDC) && x.topics[0] === AUTHORIZATION_USED && igual(x.topics[1], "0x" + relleno(cartera)));
        salidas.push({
          transaccion: l.transactionHash,
          nonce: usada?.topics[2] ?? "",
          importe: String(BigInt(l.data)),
          hacia: "0x" + l.topics[2].slice(26),
          confirmada: recibo.status === "0x1",
          enviada_por: recibo.from,
          marca_coinbase: !!tx?.input.includes(MARCA_CDP),
          bloque: Number(recibo.blockNumber),
          hora: b ? new Date(Number(b.timestamp) * 1000).toISOString() : "",
          leido_en: nodo,
        });
      }
      visto = salidas;
    } catch {
      // un nodo público puede ir por detrás o limitar: se vuelve a mirar
    }
    if (visto?.length || Date.now() >= fin) return visto;
  }
}

/** En el ensayo: no ha salido nada de la cartera. */
async function nadaHaSalido(bloque, enBase) {
  di("\n5. Base, leída aparte del servidor");
  const nada = await salidasDesde(bloque, 0);
  comprueba(nada?.length === 0, nada ? `no ha salido nada de la cartera (leído en ${nodo})` : "no he podido leer los movimientos de la cartera");
  const ahora = await saldoEnBase();
  comprueba(ahora === enBase, `la cartera sigue con ${usdc(ahora)}`);
}

/** El pago que se acaba de pedir, leído en Base aparte del servidor: quién lo ha enviado, cuánto y hacia dónde. */
async function leeElPago(r, { bloque, caduca, pagado, sinCobrar }) {
  di("\n5. El pago en Base, leído aparte del servidor");
  let espera = 30;
  if (pagado && r.pago.pending) {
    // Entregado sin confirmar: solo cuando caduca lo firmado se sabe que ya no va a salir.
    espera = Math.max(espera, Math.ceil((caduca - Date.now()) / 1000) + 15);
    di(`     el servidor lo da por enviado, sin confirmar: lo busco hasta las ${hora(Date.now() + espera * 1000)} como mucho`);
  }
  const salidas = await salidasDesde(bloque, espera);
  const s = salidas?.[0];
  registro.guardar = s ? [`transacción ${s.transaccion}`, `nonce ${s.nonce}`] : [...new Set(`${r.pago?.transaction} ${r.texto}`.match(/0x[0-9a-fA-F]{64}\b/g) ?? [])].map((x) => `${x} (lo ha dado el servidor)`);
  if (s) {
    const relayer = igual(s.enviada_por, RELAYER);
    di(`     transacción: ${s.transaccion}\n     nonce: ${s.nonce}`);
    comprueba(s.confirmada, `confirmada en el bloque ${s.bloque}, a las ${hora(s.hora)} (recibo leído en ${s.leido_en})`);
    if (!llamada) comprueba(relayer, `la ha enviado ${s.enviada_por}, ${relayer ? "" : "que no es "}nuestro relayer`);
    else if (relayer) di(`  OJO la ha enviado ${s.enviada_por}: ha cobrado nuestro relayer, no Coinbase`);
    else comprueba(true, `la ha enviado ${s.enviada_por}, que no es nuestro relayer: ha cobrado Coinbase (${s.marca_coinbase ? "lleva su marca, cdp_facil" : "pero no lleva su marca, cdp_facil: que lo mire la sesión de Claude"})`);
    if (llamada) registro.cobrado_por = relayer ? "relayer" : "coinbase";
    comprueba(salidas.length === 1 && s.importe === String(PRUEBA.importe) && igual(s.hacia, VAULT), `${salidas.length === 1 ? "una sola salida" : `${salidas.length} salidas`} de la cartera: ${usdc(s.importe)} hacia ${s.hacia}, ${igual(s.hacia, VAULT) ? "" : "que no es "}el vault`);
    if (pagado) comprueba(igual(s.transaccion, r.pago.transaction), "es la transacción que ha dado el servidor");
  } else if (sinCobrar && salidas) {
    comprueba(true, `no ha salido nada de la cartera en ${espera} s (leído en ${nodo})`);
  } else {
    comprueba(false, salidas ? `en ${espera} s no se ve ninguna salida de la cartera (leído en ${nodo})` : "no he podido leer los movimientos de la cartera");
    if (Date.now() < caduca) di(`     Lo firmado caduca a las ${hora(caduca)}: hasta entonces todavía podría salir.`);
  }
  return salidas;
}

/** El servidor dice que no ha cobrado. Solo se da por bueno si no ha salido nada y los dos saldos siguen igual. */
async function daPorNoPagado(r, { salidas, antes, tras, enBase, caduca }) {
  if (salidas?.length !== 0 || tras !== antes) return;
  if (!comprueba((await saldoEnBase()) === enBase, `la cartera sigue con ${usdc(enBase)} y el saldo en ToolSnap, en ${usdc(tras)}`)) return;
  if (!/(Retry|Try again) in a few minutes\. Nothing ran/.test(r.texto)) {
    registro.no_pagado = true;
    throw new Parar(`No se ha pagado nada: el servidor ha rechazado el pago, o no ha podido cobrarlo.\nNo lo repitas y avisa a la sesión de Claude. El resultado queda en\n${REGISTRO}`);
  }
  registro[INTENTADO] = false;
  registro.no_antes = new Date(caduca).toISOString();
  throw new Parar(`No se ha pagado nada: al servidor le ha fallado algo pasajero antes de cobrar.\nPuedes volver a lanzar el mismo comando a partir de las ${hora(caduca)}, cuando ya no valga lo que se ha firmado.`);
}
/** Lo que contesta el servidor cuando rechaza un pago antes de cobrar. Solo habla de ese intento. */
const NO_EN_ESTE_INTENTO = "Nothing ran and nothing was charged on this attempt.";

/** El compañero publicado en npm, hablado por stdio como lo haría un cliente MCP. */
function arranca() {
  const env = { ...process.env };
  for (const k of ["TOOLSNAP_REMOTE", "TOOLSNAP_PAY_TO", "TOOLSNAP_PREPAID", "TOOLSNAP_AUTO_DEPOSIT_USDC"]) delete env[k];
  // Con una API key el compañero no usa la cartera. Este valor no tiene forma
  // de clave: lo descarta y no llega a abrir ~/.config/toolsnap/api-key.
  env.TOOLSNAP_API_KEY = "sin-api-key-en-esta-prueba";
  Object.assign(env, PRUEBA.env);
  const carpeta = mkdtempSync(path.join(tmpdir(), "toolsnap-prueba-"));
  process.on("exit", () => rmSync(carpeta, { recursive: true, force: true }));
  const hijo = spawn("npx", ["--min-release-age=0", "-y", PAQUETE], { cwd: carpeta, env, stdio: ["pipe", "pipe", "pipe"] });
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
  const pruebas = ["--llamada", "--otra-llamada", "--otro-deposito"];
  const rara = opciones.find((o) => o !== "--ensayo" && !pruebas.includes(o));
  if (rara) throw new Parar(`No conozco la opción ${rara}. No se ha pagado nada.`);
  if (pruebas.filter((o) => opciones.includes(o)).length > 1) throw new Parar(`${pruebas.join(", ")} son pruebas distintas: elige una. No se ha pagado nada.`);
  if (!/^0x[0-9a-fA-F]{40}$/.test(cartera)) throw new Parar("Falta la dirección pública de la cartera (0x y 40 cifras). Nunca la clave.");
  const previo = !ensayo && existsSync(REGISTRO) ? JSON.parse(readFileSync(REGISTRO, "utf8")) : {};
  if (previo[INTENTADO]) throw new Parar(`Esta prueba ya firmó un pago. No pago dos veces. El resultado está en ${REGISTRO}`);
  if (Date.now() < Date.parse(previo.no_antes)) throw new Parar(`Lo que se firmó en el intento anterior vale hasta las ${hora(previo.no_antes)}. Vuelve a lanzarlo después. Ahora no se ha pagado nada.`);
  if (previo.no_antes) registro.intento_anterior = { fecha: previo.fecha, parada: previo.parada, ...previo.deposito, ...previo.pago };

  di("\n1. Antes de pagar (solo lectura)");
  const aviso = await post(MCP, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: PRUEBA.tool, arguments: PRUEBA.args } });
  const a = (aviso.error?.data ?? aviso.result?.structuredContent)?.accepts?.[0] ?? {};
  const enBase = await saldoEnBase();
  const bien = [
    comprueba(igual(a.payTo, VAULT), `el servidor pide pagar a ${a.payTo}, ${igual(a.payTo, VAULT) ? "" : "que no es "}el vault de la empresa`),
    comprueba(a.network === "eip155:8453" && igual(a.asset, USDC) && a.amount === String(PRUEBA.importe), `${llamada ? `precio de ${PRUEBA.tool}:` : "depósito mínimo de"} ${usdc(a.amount ?? 0)} en Base`),
    comprueba(enBase >= PRUEBA.importe, `la cartera ${cartera} tiene ${usdc(enBase)} en Base y hacen falta ${usdc(PRUEBA.importe)}`),
  ].every(Boolean);
  if (!bien && !ensayo) throw new Parar("No cumple lo de arriba. No se ha firmado ni pagado nada.");

  if (!ensayo) {
    if (!process.stdin.isTTY) throw new Parar("Hace falta una persona en un terminal para confirmar. No se ha pagado nada.");
    di(`\nVan a salir ${usdc(PRUEBA.importe)} de la cartera que tenga configurada el compañero, que tiene que ser\n${cartera}, hacia ${VAULT}.\n${PRUEBA.aviso(enBase)}`);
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
    if (llamada) return await pagoPorLlamada(c, saldo, antes, enBase, Math.min(Number(a.maxTimeoutSeconds) || VALIDEZ, VALIDEZ));
    if (antes >= (otro ? DEPOSITO : 1n) && !ensayo) throw new Parar(`Esta cartera ya tiene ${otro ? "0,50 USDC o más" : "saldo"} en ToolSnap: puede que la prueba ya se hiciera. No se ha pagado nada.`);
    const bloque = await rpc("eth_blockNumber", []); // desde aquí se busca el pago en la cadena

    di("\n4. account_deposit");
    registro[INTENTADO] = !ensayo; // antes de llamar: si algo se corta aquí, no se repite
    guarda();
    const pedido = Date.now();
    const dep = await c.tool("account_deposit", {});
    const segundos = (Date.now() - pedido) / 1000;
    registro.deposito = { pedido: new Date(pedido).toISOString(), segundos, saldo_antes: String(antes) };
    const d = json(dep.texto);
    // Solo estas dos respuestas dicen que no se firmó nada; cualquier otra se trata como dinero en el aire.
    const rechazado = /^Deposit required\. Not deposited: /.test(dep.texto);
    if (dep.fallo && !dep.caido && (rechazado || /^Deposit required\.?$/.test(dep.texto))) {
      registro[INTENTADO] = false;
      guarda();
      di(`     ${dep.texto}`);
      if (!ensayo) throw new Parar(rechazado ? "El compañero no ha querido depositar. No se ha pagado nada." : "El compañero no ha encontrado ninguna cartera. No se ha pagado nada.");
      await nadaHaSalido(bloque, enBase);
      throw new Parar("Fin del ensayo: el servidor pide el depósito y no se ha firmado nada.");
    }
    const abonado = !dep.fallo && dep.pago?.success === true;
    // Solo habla de este intento: abajo se contrasta con Base y con los saldos.
    const sinCobrar = dep.fallo && !dep.caido && dep.texto.includes(NO_EN_ESTE_INTENTO);
    const caduca = pedido + (segundos + VALIDEZ) * 1000;
    di(`     ${abonado ? `transacción: ${dep.pago.transaction}` : dep.texto}`);
    di(`     ha tardado ${segundos.toFixed(1).replace(".", ",")} s en contestar`);
    if (abonado) {
      comprueba(igual(d.address, cartera), `ha pagado la cartera indicada (${d.address})`);
      comprueba(d.deposited_usdc === "0.500000", `abonado: ${d.deposited_usdc} USDC`);
    }

    const salidas = await leeElPago(dep, { bloque, caduca, pagado: abonado, sinCobrar });
    registro.deposito.salidas = salidas;

    di("\n6. account_balance");
    const tras = await saldo();
    registro.deposito.saldo_despues = tras === null ? null : String(tras);
    if (sinCobrar) await daPorNoPagado(dep, { salidas, antes, tras, enBase, caduca });
    comprueba(tras === antes + DEPOSITO, `saldo en ToolSnap: ${tras === null ? "no lo ha dado" : usdc(tras)} (tiene que ser ${usdc(antes + DEPOSITO)})`);
    if (!abonado) throw new Parar(salidas?.length && tras === antes + DEPOSITO ? "El servidor no ha llegado a confirmarlo, pero el depósito está cobrado y abonado." : "El servidor no ha confirmado el depósito.");
    if (otro) {
      await compruebaSalida(enBase);
      return resumen();
    }

    di("\n7. doc_extract con el RFC 2324");
    const doc = await c.tool("doc_extract", { url: RFC, schema: { status_418: { type: "string", description: "Status code 418 with its reason phrase, exactly as written" } } });
    const x = json(doc.texto);
    if (doc.fallo) di(`     ${doc.texto}`);
    comprueba(/teapot/i.test(x.fields?.status_418 ?? ""), `valor: ${x.fields?.status_418}`);
    comprueba(x.pages?.status_418 === 3, `página: ${x.pages?.status_418} (tiene que ser la 3)`);
    comprueba(x.pages_verified?.status_418 === true, `pages_verified: ${x.pages_verified?.status_418}`);
    di(`     cobrado según el servidor: ${doc.pago?.charged_usdc ?? "no lo dice"}`);

    di("\n8. account_balance");
    const fin = await saldo();
    comprueba(fin === antes + DEPOSITO - PRECIO, `saldo final: ${fin === null ? "no lo ha dado" : usdc(fin)} (tiene que ser ${usdc(antes + DEPOSITO - PRECIO)})`);
    await compruebaSalida(enBase);
  } finally {
    c.cierra();
  }
  return resumen();
}

/** Un pago x402 por llamada, y otra llamada que el tope de la sesión frena. */
async function pagoPorLlamada(c, saldo, antes, enBase, validez) {
  const bloque = await rpc("eth_blockNumber", []); // desde aquí se busca el pago en la cadena
  di(`\n4. ${PRUEBA.tool}, pagada en esta llamada`);
  registro[INTENTADO] = !ensayo; // antes de llamar: si algo se corta aquí, no se repite
  guarda();
  const pedido = Date.now();
  const una = await c.tool(PRUEBA.tool, PRUEBA.args);
  const segundos = (Date.now() - pedido) / 1000;
  registro.pago = { pedido: new Date(pedido).toISOString(), segundos, saldo_antes: String(antes) };
  if (una.sinPago) {
    registro[INTENTADO] = false;
    guarda();
    di(`     ${una.final}`);
    if (!ensayo) throw new Parar(/Not paid: /.test(una.final) ? "El compañero no ha querido pagar. No se ha pagado nada." : "El compañero no ha encontrado ninguna cartera. No se ha pagado nada.");
    await nadaHaSalido(bloque, enBase);
    throw new Parar("Fin del ensayo: el servidor pide el pago y no se ha firmado nada.");
  }
  const pagado = !una.fallo && una.pago?.success === true;
  // Dice que no ha cobrado, o vuelve a pedir el pago porque no acepta este. Abajo se contrasta con Base y con el saldo.
  const sinCobrar = una.fallo && !una.caido && (una.texto.includes(NO_EN_ESTE_INTENTO) || una.texto.includes("You were not charged.") || !!json(una.texto).x402Version);
  const caduca = pedido + (segundos + validez) * 1000;
  di(`     ${pagado ? `transacción: ${una.pago.transaction}${una.pago.pending ? " (enviada, sin confirmar todavía)" : ""}` : json(una.texto).error ?? una.final}`);
  di(`     ha tardado ${segundos.toFixed(1).replace(".", ",")} s en contestar`);
  if (pagado) {
    comprueba(igual(una.pago.payer, cartera), `ha pagado la cartera indicada (${una.pago.payer})`);
    comprueba(una.texto.trim() === JSON.stringify(SHASUM), `resultado: ${una.texto.trim()} (el shasum de ${PAQUETE})`);
  }

  const salidas = await leeElPago(una, { bloque, caduca, pagado, sinCobrar });
  registro.pago.salidas = salidas;
  const compruebaSaldo = async () => {
    const tras = await saldo();
    registro.pago.saldo_despues = tras === null ? null : String(tras);
    comprueba(tras === antes, `saldo en ToolSnap: ${tras === null ? "no lo ha dado" : usdc(tras)} (no tiene que cambiar)`);
    return tras;
  };
  if (!pagado) {
    di("\n6. account_balance");
    const tras = await compruebaSaldo();
    if (sinCobrar) await daPorNoPagado(una, { salidas, antes, tras, enBase, caduca });
    throw new Parar(salidas?.length ? "El dinero ha salido de la cartera, pero el servidor no ha entregado el resultado." : "El pago no está confirmado.");
  }

  di("\n6. La misma llamada otra vez, por encima del tope de la sesión");
  const dos = await c.tool(PRUEBA.tool, PRUEBA.args);
  di(`     ${dos.final}`);
  comprueba(dos.sinPago && /^Not paid: .*TOOLSNAP_MAX_SESSION_USDC=0\.02\b/.test(dos.final), "el compañero la frena y no firma nada");

  di("\n7. account_balance");
  await compruebaSaldo();
  await compruebaSalida(enBase);
  return resumen();
}

async function compruebaSalida(enBase) {
  let ahora = await saldoEnBase();
  for (let i = 0; i < 3 && ahora === enBase; i++) {
    await pausa(3); // un nodo público puede ir unos segundos por detrás
    ahora = await saldoEnBase();
  }
  comprueba(enBase - ahora === PRUEBA.importe, `han salido de la cartera ${usdc(enBase - ahora)}`);
}

function resumen() {
  const mal = registro.comprobaciones.filter((k) => !k.bien).length;
  const relayer = registro.cobrado_por === "relayer"; // un pago correcto, pero no es lo que se quería probar
  di(`\n${mal ? `${mal === 1 ? "Una cosa no cuadra (la marcada" : `${mal} cosas no cuadran (las marcadas`} con NO).` : relayer ? "El pago está bien, pero NO prueba los cobros por Coinbase: lo ha cobrado nuestro relayer. No lo repitas." : "Todo cuadra."} Dile a la sesión de Claude que ya está; el resultado queda en\n${REGISTRO}`);
  if (mal) queHacer();
  return mal || relayer ? 1 : 0;
}

/** Se pidió el pago y algo no cuadra: el dinero puede haber salido. */
function queHacer() {
  di("\nQUÉ HACER: el dinero puede haber salido de la cartera.");
  di("  1. NO lo repitas, ni aquí ni de otra forma, y no recargues la cartera.");
  di(`  2. Guarda esto:${registro.guardar?.length ? registro.guardar.map((x) => `\n     ${x}`).join("") : " el fichero de resultado (no ha salido ni transacción ni nonce)."}`);
  di(`  3. Avisa a la sesión de Claude, que lo comprueba sin pagar. El resultado queda en\n     ${REGISTRO}`);
}

main()
  .catch((e) => {
    registro.parada = limpio(e.message);
    di(`\n${e instanceof Parar ? "" : "Error: "}${e.message}`);
    if (registro[INTENTADO] && !registro.no_pagado) queHacer();
    else if (!(e instanceof Parar)) di("No se ha pagado nada.");
    return ensayo && e.message.startsWith("Fin del ensayo") && registro.comprobaciones.every((k) => k.bien) ? 0 : 1;
  })
  .then((codigo) => {
    if (registro.pasos.length) guarda();
    process.exitCode = codigo;
  });
