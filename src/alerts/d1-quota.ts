import type { Env } from "../index.js";
import { MutedCronError } from "./cron-status.js";
import { sendTelegram } from "./telegram.js";

/**
 * Aviso antes de agotar las filas leidas de D1 del dia (2027-01). Al llegar al
 * limite del plan Free, D1 rechaza todas las consultas hasta las 00:00 UTC:
 * caen el portal, el saldo y el acceso por OAuth (paso el 2026-10-19).
 *
 * El limite es POR CUENTA («When your account hits the daily read and/or write
 * limits...», developers.cloudflare.com/d1/platform/pricing), asi que la
 * consulta no filtra por base: suma todas las de la cuenta, tambien las que se
 * creen despues. Lee la API de metricas de Cloudflare, que no gasta filas de
 * D1 y va con unos minutos de retraso.
 *
 * Estado en KV (X402_NONCES), pensado para no repetir avisos ni gastar puts:
 *  - `cuota-d1:{dia UTC}`: el umbral mas alto ya avisado. Como mucho dos puts
 *    al dia. Se escribe ANTES de enviar: si el KV no acepta la marca no se
 *    envia, porque sin marca el aviso sonaria en cada pasada. Si Telegram
 *    falla se deshace, y la pasada siguiente lo reintenta.
 *  - `cuota-d1-fallo`: desde cuando no se puede leer la cuota. Un fallo suelto
 *    de la API no suena; si dura mas de una hora se avisa UNA vez, porque una
 *    alarma ciega (token caducado) parece lo mismo que una que no salta.
 */

/** Filas leidas al dia en Workers Free. Al pasar a Workers Paid este aviso sobra: borra el secret. */
export const D1_DAILY_ROWS_READ_LIMIT = 5_000_000;
/** En % del limite, de menor a mayor. */
export const QUOTA_THRESHOLDS = [70, 90] as const;

const GRAPHQL = "https://api.cloudflare.com/client/v4/graphql";
const REQUEST_TIMEOUT_MS = 10_000;
const DAY_KEY_TTL_SEC = 2 * 24 * 60 * 60;
/** Si sigue ciego al caducar la clave, el aviso vuelve a salir: un recordatorio a la semana. */
const FAILING_KEY_TTL_SEC = 7 * 24 * 60 * 60;
const BLIND_AFTER_MS = 60 * 60 * 1000;

export const quotaKey = (day: string): string => `cuota-d1:${day}`;
export const QUOTA_FAILING_KEY = "cuota-d1-fallo";

const utcDay = (now: number): string => new Date(now).toISOString().slice(0, 10);

/** El umbral mas alto alcanzado, o 0. */
export function crossedThreshold(rowsRead: number): number {
  let crossed = 0;
  for (const t of QUOTA_THRESHOLDS) if (rowsRead * 100 >= D1_DAILY_ROWS_READ_LIMIT * t) crossed = t;
  return crossed;
}

/** Filas leidas en un dia UTC por todas las bases D1 de la cuenta. Lanza si la API no da una cifra fiable. */
async function fetchRowsRead(accountId: string, token: string, day: string): Promise<number> {
  const query = `query ($account: string!, $day: Date!) {
    viewer { accounts(filter: { accountTag: $account }) {
      d1AnalyticsAdaptiveGroups(limit: 1, filter: { date: $day }) { sum { rowsRead } }
    } }
  }`;
  const res = await fetch(GRAPHQL, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ query, variables: { account: accountId, day } }),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const body = (await res.json()) as {
    data?: { viewer?: { accounts?: Array<{ d1AnalyticsAdaptiveGroups?: Array<{ sum?: { rowsRead?: unknown } }> }> } } | null;
    errors?: Array<{ message?: string }> | null;
  };
  // GraphQL contesta 200 tambien cuando falla (sin permiso, cuenta que no ve).
  if (body.errors?.length) throw new Error(body.errors.map((e) => e.message ?? "error sin texto").join("; "));
  const groups = body.data?.viewer?.accounts?.[0]?.d1AnalyticsAdaptiveGroups;
  if (!Array.isArray(groups)) throw new Error("respuesta sin datos de la cuenta");
  if (groups.length === 0) return 0; // Dia recien empezado: aun no hay lecturas.
  const rows = groups[0]?.sum?.rowsRead;
  if (typeof rows !== "number" || !Number.isFinite(rows)) throw new Error("respuesta sin filas leidas");
  return rows;
}

const millions = (rows: number): string => (rows / 1_000_000).toFixed(2).replace(".", ",");

function timeToReset(now: number): string {
  const minutes = Math.ceil((Date.parse(`${utcDay(now)}T00:00:00Z`) + 24 * 60 * 60 * 1000 - now) / 60_000);
  const h = Math.floor(minutes / 60);
  return h > 0 ? `${h} h ${minutes % 60} min` : `${minutes} min`;
}

export function formatQuotaAlert(rowsRead: number, threshold: number, now: number): string {
  const top = threshold === QUOTA_THRESHOLDS[QUOTA_THRESHOLDS.length - 1];
  const percent = Math.floor((rowsRead * 100) / D1_DAILY_ROWS_READ_LIMIT);
  return [
    `${top ? "🔴" : "🟠"} *D1 al ${percent} % del límite diario de lecturas*`,
    `${millions(rowsRead)} de ${millions(D1_DAILY_ROWS_READ_LIMIT)} millones de filas, sumando todas las bases de la cuenta.`,
    `Se pone a cero en ${timeToReset(now)} (00:00 UTC).`,
    percent >= 100
      ? "D1 puede estar rechazando consultas: fallan el portal, el saldo y el acceso por OAuth."
      : "Si se agota, fallan el portal, el saldo y el acceso por OAuth hasta esa hora.",
    "Hasta entonces, no abras el panel de analytics ni lances consultas a D1. Qué lo gasta: métricas de la base en el dashboard de Cloudflare.",
  ].join("\n");
}

/**
 * Apunta que no se puede leer la cuota y, si dura mas de BLIND_AFTER_MS, lo
 * avisa una vez. Nunca lanza.
 */
async function noteFailure(env: Env, reason: string, now: number): Promise<void> {
  const kv = env.X402_NONCES;
  try {
    const raw = await kv.get(QUOTA_FAILING_KEY);
    if (raw === null) {
      await kv.put(QUOTA_FAILING_KEY, String(now), { expirationTtl: FAILING_KEY_TTL_SEC });
      return;
    }
    const [since, told] = raw.split(":");
    if (told || now - Number(since) < BLIND_AFTER_MS) return;
    await kv.put(QUOTA_FAILING_KEY, `${since}:avisado`, { expirationTtl: FAILING_KEY_TTL_SEC });
    const sent = await sendTelegram(
      env,
      [
        "🟠 *Aviso de cuota de D1 sin datos*",
        `Desde hace más de una hora no se puede leer el consumo: \`${reason.replace(/`/g, "'")}\``,
        "Mientras siga así, no habrá aviso al 70 % ni al 90 %. Comprueba si ha caducado el token del secret `CUOTA_CF_TOKEN`.",
      ].join("\n")
    );
    if (!sent) await kv.put(QUOTA_FAILING_KEY, String(since), { expirationTtl: FAILING_KEY_TTL_SEC });
  } catch (err) {
    console.warn("d1-quota: KV no disponible:", err instanceof Error ? err.message : String(err));
  }
}

/** La API ha vuelto: cierra el incidente. Nunca lanza: no puede estorbar al aviso de cuota. */
async function clearFailure(kv: KVNamespace): Promise<void> {
  try {
    if ((await kv.get(QUOTA_FAILING_KEY)) !== null) await kv.delete(QUOTA_FAILING_KEY);
  } catch (err) {
    console.warn("d1-quota: KV no disponible:", err instanceof Error ? err.message : String(err));
  }
}

/**
 * Una pasada. Sin CUOTA_CF_TOKEN no hace nada. Si la API falla lanza
 * MutedCronError: se ve en el panel y en los logs, sin el aviso de «cron
 * fallando» que runTask repetiria cada seis horas.
 */
export async function checkD1Quota(env: Env, now = Date.now()): Promise<void> {
  const token = env.CUOTA_CF_TOKEN?.trim();
  const accountId = env.VIGIA_ACCOUNT_ID;
  if (!token || !accountId || !env.TELEGRAM_BOT_TOKEN || !env.TELEGRAM_CHAT_ID) return;
  const kv = env.X402_NONCES;
  const day = utcDay(now);

  let rowsRead: number;
  try {
    rowsRead = await fetchRowsRead(accountId, token, day);
  } catch (err) {
    // Un token mal pegado (con un salto de linea dentro) hace que fetch lo cite
    // entero en su error: se tapa antes de que llegue a un log, al KV o a Telegram.
    const reason = (err instanceof Error ? err.message : String(err)).replaceAll(token, "[token]").slice(0, 200);
    await noteFailure(env, reason, now);
    throw new MutedCronError(`no se pudo leer la cuota de D1: ${reason}`);
  }
  await clearFailure(kv);

  const threshold = crossedThreshold(rowsRead);
  if (threshold === 0) return;
  const previous = await kv.get(quotaKey(day));
  if (Number(previous ?? 0) >= threshold) return;
  await kv.put(quotaKey(day), String(threshold), { expirationTtl: DAY_KEY_TTL_SEC });
  if (await sendTelegram(env, formatQuotaAlert(rowsRead, threshold, now))) return;
  console.warn(`d1-quota: no se pudo enviar el aviso del ${threshold} %, se reintenta en la siguiente pasada`);
  if (previous === null) await kv.delete(quotaKey(day));
  else await kv.put(quotaKey(day), previous, { expirationTtl: DAY_KEY_TTL_SEC });
}
