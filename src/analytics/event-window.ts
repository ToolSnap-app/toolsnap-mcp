/**
 * Las llamadas de los ultimos 30 d, leidas UNA vez, y todo lo que el panel saca
 * de ellas.
 *
 * Por que (2027-01-01): una carga de /analytics lanzaba diez consultas sobre
 * las mismas filas de 30 d, y las que agrupaban contaban cada fila dos veces
 * (entra y sale del B-tree temporal). Con ~35 k llamadas eran ~395 k filas
 * leidas por carga: unas doce cargas del 27-12-2026 gastaron el 82 % de los
 * 5 M diarios de D1. No faltaba un indice: sobraban lecturas. Ahora se leen en
 * crudo una vez y se agrupan aqui.
 *
 * La lectura va por paginas, de la llamada mas nueva a la mas vieja, asi que no
 * hay un LIMIT que recorte al crecer el trafico. Si algun dia se llega a
 * MAX_EVENT_PAGES paginas, lo que falta es lo mas viejo, `incompleteBefore`
 * dice desde cuando si esta todo, y el panel lo ensena: nunca en silencio.
 */
import { FAMILIES } from "../tools/catalog.js";
import { DEPOSIT_TYPES, EXECUTED_TYPES } from "./payment-types.js";
import type { ToolCogsRow } from "./cogs.js";
import type { ErrorRowIn, WindowCuts } from "./queries.js";

const DAY_MS = 86_400_000;

/** Filas por consulta: ~2 MB de respuesta, lejos de los 50 MB que admite D1. */
export const EVENT_PAGE_ROWS = 20_000;
/**
 * 120.000 llamadas en 30 d, mas del triple de las de enero de 2027. El freno es
 * la memoria del isolate (128 MB): hay que guardar latencias, sesiones y agentes
 * de cada llamada para sacar percentiles y unicos, y con 200.000 no cabria con
 * holgura. Antes de acercarse, lo que toca es un resumen diario por herramienta
 * y cliente, como analytics_daily, y no subir este numero.
 */
export const MAX_EVENT_PAGES = 6;

/** Una llamada, en el orden de columnas de eventPageSql. */
export type EventRow = readonly [
  id: number,
  ts: number,
  tool: string,
  type: string,
  payer: string,
  revenue: number,
  latencyMs: number,
  clientName: string | null,
  probe: number,
  sessionId: string | null,
  cogs: number | null,
  detail: string | null,
  userAgent: string | null,
];

/**
 * Una pagina. Recorre idx_ae_noconnect_ts hacia atras, que ya esta en orden de
 * (ts, id): sin B-tree temporal, una fila leida por llamada. `detail` y el
 * User-Agent solo hacen falta en los fallos, y son las columnas largas.
 */
export function eventPageSql(probeSql: string, filterSql: string, next: boolean): string {
  return `SELECT id, ts, tool_name, payment_type, payer, revenue_usdc, latency_ms, client_name,
                  COALESCE(${probeSql}, 0) AS probe, session_id, cogs_usdc,
                  CASE WHEN payment_type != 'free_tool' THEN detail END AS detail,
                  CASE WHEN payment_type != 'free_tool' THEN client END AS client
           FROM analytics_events
           WHERE ts >= ?${next ? " AND ts <= ? AND (ts < ? OR id < ?)" : ""} AND payment_type != 'connect'${filterSql}
           ORDER BY ts DESC, id DESC
           LIMIT ?`;
}

/**
 * Pasa a `onRow` cada llamada desde `since`, de la mas nueva a la mas vieja.
 * Devuelve null si se han leido todas, o el ts a partir del cual estan
 * completas si se ha llegado al tope de paginas.
 */
export async function readEvents(
  db: D1Database,
  opts: { since: number; probeSql: string; filterSql: string; pageRows?: number; maxPages?: number },
  onRow: (row: EventRow) => void
): Promise<number | null> {
  const pageRows = opts.pageRows ?? EVENT_PAGE_ROWS;
  const maxPages = opts.maxPages ?? MAX_EVENT_PAGES;
  let last: EventRow | undefined;
  for (let page = 0; page < maxPages; page++) {
    const sql = eventPageSql(opts.probeSql, opts.filterSql, !!last);
    const binds = last ? [opts.since, last[1], last[1], last[0], pageRows] : [opts.since, pageRows];
    const rows = await db.prepare(sql).bind(...binds).raw<[...EventRow]>();
    for (const row of rows) onRow(row);
    if (rows.length < pageRows) return null;
    last = rows[rows.length - 1];
  }
  // La ultima pagina salio llena: puede quedar algo, tambien en su mismo milisegundo.
  return last ? last[1] + 1 : null;
}

/** tool_name -> posiciones de sus familias en el catalogo (una tool puede estar en varias). */
const FAMILY_IDS = Object.keys(FAMILIES);
const TOOL_FAMILIES: ReadonlyMap<string, readonly number[]> = (() => {
  const map = new Map<string, number[]>();
  Object.values(FAMILIES).forEach((family, i) => {
    for (const tool of family.tools) map.set(tool, [...(map.get(tool) ?? []), i]);
  });
  return map;
})();

/**
 * Fase 25.15 — tipos que aparecen en "Recent errors" (el log del panel).
 * NO alimentan error_rate_by_tool: ese grafico solo cuenta `tool_error`, que
 * es lo unico que puede ser un fallo de ToolSnap (ver isPagedToolError). El
 * handshake normal de x402 (402_rejected + no_payment_payload) tampoco entra
 * aqui: es Payment mix, no un error.
 */
const LOGGED_FAILURE_TYPES: ReadonlySet<string> = new Set([
  "402_rejected",
  "prepaid_insufficient",
  "prepaid_rejected",
  "deposit_failed",
  "fiat_deposit_failed",
  "api_key_rejected",
  "api_key_insufficient",
  "oauth_insufficient",
  "oauth_rejected",
  "settle_failed",
  "tool_error",
]);
/** El log ensena los ultimos; las cifras salen de todas las filas. */
const LOGGED_FAILURES_SHOWN = 200;

const DEPOSITS: ReadonlySet<string> = new Set(DEPOSIT_TYPES);
const EXECUTED: ReadonlySet<string> = new Set(EXECUTED_TYPES);

type DayCuts = WindowCuts & { day: number };
export type ToolDayRow = DayCuts & ToolCogsRow;
export type ClientDayRow = DayCuts & { client: string; probe: number };
export interface OutcomeRow {
  type: string;
  c30: number;
  c7: number;
  c1: number;
}
export interface FailureRow {
  ts: number;
  tool: string;
  type: string;
  payer: string;
  client_name: string | null;
  client: string | null;
  detail: string | null;
}
export interface SessionFunnelRow {
  client: string;
  sessions: number;
  sessions_with_call: number;
  sessions_family_complete: number;
  sessions_paid: number;
}

export interface EventRollup {
  totals: WindowCuts & { p30: number; p7: number; p1: number };
  toolDays: ToolDayRow[];
  /** Incluye a los escaneres (`probe`), aunque el resto de cifras no los cuente. */
  clientDays: ClientDayRow[];
  outcomes: OutcomeRow[];
  /** [ts, ingresos, es deposito] desde `seriesFrom` (rollupSeries). */
  series: Array<[number, number, number]>;
  /** [payer, sesion, ts] de las llamadas con pseudonimo (rollupAgents). */
  agents: Array<[string, string | null, number]>;
  errors: ErrorRowIn[];
  latencies: Array<{ ts: number; tool: string; latency_ms: number }>;
  failures: FailureRow[];
  sessions: SessionFunnelRow[];
}

const noCuts = (): WindowCuts => ({ c30: 0, c7: 0, c1: 0, r30: 0, r7: 0, r1: 0 });
const compare = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/**
 * Acumula llamadas que llegan de la mas nueva a la mas vieja. `includeProbes`
 * es el boton "trafico interno" del panel: sin el, los escaneres solo cuentan
 * en `clientDays`. Lo interno ya lo quita el SQL.
 */
export function eventRollup(opts: {
  since7: number;
  since1: number;
  seriesFrom: number;
  includeProbes: boolean;
}): { add: (row: EventRow) => void; result: () => EventRollup } {
  const { since7, since1, seriesFrom, includeProbes } = opts;
  const totals = noCuts();
  const payers = { p30: new Set<string>(), p7: new Set<string>(), p1: new Set<string>() };
  const tools = new Map<string, Map<number, ToolDayRow>>();
  const clients = [new Map<string, Map<number, ClientDayRow>>(), new Map<string, Map<number, ClientDayRow>>()];
  const outcomes = new Map<string, OutcomeRow>();
  const sessions = new Map<string, { client: string; calls: number[]; paid: boolean }>();
  const series: EventRollup["series"] = [];
  const agents: EventRollup["agents"] = [];
  const errors: ErrorRowIn[] = [];
  const latencies: EventRollup["latencies"] = [];
  const failures: FailureRow[] = [];

  const count = (row: WindowCuts, in7: boolean, in1: boolean, usage: number): void => {
    row.c30 += 1;
    row.r30 += usage;
    if (in7) {
      row.c7 += 1;
      row.r7 += usage;
    }
    if (in1) {
      row.c1 += 1;
      row.r1 += usage;
    }
  };
  const dayOf = <T>(byKey: Map<string, Map<number, T>>, key: string, day: number, make: () => T): T => {
    let days = byKey.get(key);
    if (!days) byKey.set(key, (days = new Map()));
    let row = days.get(day);
    if (!row) days.set(day, (row = make()));
    return row;
  };

  const add = (row: EventRow): void => {
    const [, ts, tool, type, payer, revenue, latencyMs, clientName, probe, sessionId, cogs, detail, userAgent] = row;
    const in7 = ts >= since7;
    const in1 = ts >= since1;
    const day = Math.floor(ts / DAY_MS);
    const deposit = DEPOSITS.has(type);
    // Un deposito es una llamada del log, pero no ingreso por uso.
    const usage = deposit ? 0 : revenue;
    const client = clientName ?? "unknown";

    count(dayOf(clients[probe ? 1 : 0], client, day, () => ({ client, probe: probe ? 1 : 0, day, ...noCuts() })), in7, in1, usage);
    if (probe && !includeProbes) return;

    count(totals, in7, in1, usage);
    if (!/^anon/i.test(payer)) {
      payers.p30.add(payer);
      if (in7) payers.p7.add(payer);
      if (in1) payers.p1.add(payer);
    }

    const toolDay = dayOf(tools, tool, day, () => ({ tool, day, ...noCuts(), e30: 0, e7: 0, e1: 0, g30: 0, g7: 0, g1: 0 }));
    count(toolDay, in7, in1, usage);
    if (EXECUTED.has(type)) {
      const cost = cogs ?? 0;
      toolDay.e30! += 1;
      toolDay.g30! += cost;
      if (in7) {
        toolDay.e7! += 1;
        toolDay.g7! += cost;
      }
      if (in1) {
        toolDay.e1! += 1;
        toolDay.g1! += cost;
      }
    }

    // El 402 sin cartera es el saludo normal de x402; el resto, un pago que fallo.
    const handshake = type === "402_rejected" && (detail === null || detail === "no_payment_payload");
    const outcomeType = type !== "402_rejected" ? type : handshake ? "402_no_wallet" : "402_pay_failed";
    let outcome = outcomes.get(outcomeType);
    if (!outcome) outcomes.set(outcomeType, (outcome = { type: outcomeType, c30: 0, c7: 0, c1: 0 }));
    outcome.c30 += 1;
    if (in7) outcome.c7 += 1;
    if (in1) outcome.c1 += 1;

    if (ts >= seriesFrom) series.push([ts, revenue, deposit ? 1 : 0]);
    if (payer !== "anon") agents.push([payer, sessionId || null, ts]);
    if (latencyMs > 0) latencies.push({ ts, tool, latency_ms: latencyMs });
    if (type === "tool_error") errors.push({ ts, tool, detail, payer, client_name: clientName, client: userAgent });
    if (failures.length < LOGGED_FAILURES_SHOWN && !handshake && LOGGED_FAILURE_TYPES.has(type)) {
      failures.push({ ts, tool, type, payer, client_name: clientName, client: userAgent, detail });
    }

    if (sessionId !== null) {
      let session = sessions.get(sessionId);
      if (!session) sessions.set(sessionId, (session = { client, calls: new Array(FAMILY_IDS.length).fill(0), paid: false }));
      // La sesion es del cliente que la abrio: el de su llamada mas vieja, la ultima que llega.
      session.client = client;
      for (const family of TOOL_FAMILIES.get(tool) ?? []) session.calls[family] += 1;
      if (revenue > 0) session.paid = true;
    }
  };

  // Orden por clave y dia: es el desempate de las listas que luego se ordenan por llamadas.
  const flat = <T extends { day: number }>(byKey: Map<string, Map<number, T>>): T[] =>
    Array.from(byKey.entries())
      .sort((a, b) => compare(a[0], b[0]))
      .flatMap(([, days]) => Array.from(days.values()).sort((a, b) => a.day - b.day));

  const result = (): EventRollup => {
    // Embudo por sesion: con llamadas, con >= 3 de la misma familia, con pago.
    const funnel = new Map<string, SessionFunnelRow>();
    for (const s of sessions.values()) {
      let row = funnel.get(s.client);
      if (!row) {
        row = { client: s.client, sessions: 0, sessions_with_call: 0, sessions_family_complete: 0, sessions_paid: 0 };
        funnel.set(s.client, row);
      }
      row.sessions += 1;
      if (s.calls.some((n) => n > 0)) row.sessions_with_call += 1;
      if (s.calls.some((n) => n >= 3)) row.sessions_family_complete += 1;
      if (s.paid) row.sessions_paid += 1;
    }
    return {
      totals: { ...totals, p30: payers.p30.size, p7: payers.p7.size, p1: payers.p1.size },
      toolDays: flat(tools),
      clientDays: clients.flatMap(flat).sort((a, b) => compare(a.client, b.client)),
      outcomes: Array.from(outcomes.values()).sort((a, b) => compare(a.type, b.type)),
      series,
      agents,
      errors,
      latencies,
      failures,
      sessions: Array.from(funnel.values()).sort((a, b) => b.sessions - a.sessions || compare(a.client, b.client)),
    };
  };
  return { add, result };
}
