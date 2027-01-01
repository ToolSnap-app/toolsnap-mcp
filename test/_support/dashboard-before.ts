/**
 * El calculo del panel tal y como estaba antes de la lectura unica (commit
 * 7f13184), copiado de src/analytics/queries.ts y cogs.ts sin retocar: diez consultas
 * sobre las mismas llamadas de 30 d. Solo sirve para que
 * test/analytics-single-read.ts compare las cifras de los dos calculos sobre
 * los mismos datos. Lo que no ha cambiado se importa del codigo de verdad.
 *
 * Es un andamio: el dia que una cifra del panel cambie a proposito, se borra
 * junto con su comparacion.
 */
import { FAMILIES } from "../../src/tools/catalog.js";
import { isPagedToolError } from "../../src/alerts/error-classification.js";
import { DEPOSIT_TYPES, DEPOSIT_TYPES_SQL, EXECUTED_TYPES } from "../../src/analytics/payment-types.js";
import { ANALYTICS_RETENTION_DAYS, CONNECT_RETENTION_DAYS } from "../../src/analytics/retention.js";
import { findBrokenTools, loadHealthWindow, canaryFor, brokenToolPages, type CanaryFetch } from "../../src/alerts/health.js";
import { readCronStatuses } from "../../src/alerts/cron-status.js";
import { cogsList, type ToolCogsRow } from "../../src/analytics/cogs.js";
import {
  IS_PROBE_SQL, NON_PROBE_SQL, SURFACE_WINDOW_DAYS, WINDOW_KEYS, dailySeries, foldDays, loggedFailureClass,
  paywallFunnelByWindow, rollupAgents, rollupConnects, rollupErrorRates, rollupLatency, rollupSeries,
  type ByDay, type ClientCalls, type ErrorRateRow, type ErrorRowIn, type ToolWindowRow, type WindowCuts, type WindowKey, type WindowStats,
} from "../../src/analytics/queries.js";

const MS_24H = 24 * 60 * 60 * 1000;
const MS_7D = 7 * 24 * 60 * 60 * 1000;
const MS_30D = 30 * 24 * 60 * 60 * 1000;
const MS_365D = 365 * 24 * 60 * 60 * 1000;

const TOOL_FAMILIES: ReadonlyMap<string, string[]> = (() => {
  const map = new Map<string, string[]>();
  for (const [familyId, family] of Object.entries(FAMILIES)) {
    for (const tool of family.tools) {
      map.set(tool, [...(map.get(tool) ?? []), familyId]);
    }
  }
  return map;
})();

const LOGGED_FAILURE_TYPES = [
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
] as const;

const LOGGED_FAILURE_TYPES_SQL = LOGGED_FAILURE_TYPES.map((t) => `'${t}'`).join(", ");

const EXECUTED_SQL = `(${EXECUTED_TYPES.map((t) => `payment_type = '${t}'`).join(" OR ")})`;

const DAY_MS = 86400000;

const ROW_CAP = 50000;

const USAGE_SQL = DEPOSIT_TYPES.map((t) => `payment_type != '${t}'`).join(" AND ");

const WINDOW_CUTS_SQL = `count(*) AS c30, SUM(ts >= ?) AS c7, SUM(ts >= ?) AS c1,
                  COALESCE(SUM(CASE WHEN ${USAGE_SQL} THEN revenue_usdc END), 0) AS r30,
                  COALESCE(SUM(CASE WHEN ts >= ? AND ${USAGE_SQL} THEN revenue_usdc END), 0) AS r7,
                  COALESCE(SUM(CASE WHEN ts >= ? AND ${USAGE_SQL} THEN revenue_usdc END), 0) AS r1`;

function dayLabel(ts: number): string {
  return new Date(ts).toISOString().slice(0, 10);
}

const REVENUE_COL = { c30: "r30", c7: "r7", c1: "r1" } as const;

function windowedList<K extends string>(
  rows: readonly (Record<"c30" | "c7" | "c1", number> & Record<K, string>)[],
  key: K,
  col: "c30" | "c7" | "c1",
  limit?: number
): Array<Record<K, string> & { calls: number }> {
  const out = rows
    .filter((r) => (r[col] ?? 0) > 0)
    .map((r) => ({ [key]: r[key], calls: r[col] }) as Record<K, string> & { calls: number })
    .sort((a, b) => b.calls - a.calls);
  return limit ? out.slice(0, limit) : out;
}

function toolWindowRows(
  rows: readonly ({ tool: string } & WindowCuts)[],
  col: "c30" | "c7" | "c1",
  errors: readonly ErrorRateRow[],
  latency: WindowStats["latency_by_tool"]
): ToolWindowRow[] {
  const errorOf = new Map(errors.map((e) => [e.tool, e]));
  const latencyOf = new Map(latency.map((l) => [l.tool, l]));
  const rev = REVENUE_COL[col];
  return rows
    .filter((r) => (r[col] ?? 0) > 0)
    .map((r) => {
      const e = errorOf.get(r.tool);
      const l = latencyOf.get(r.tool);
      return {
        tool: r.tool,
        calls: r[col],
        revenue: roundUsdc(r[rev] ?? 0),
        our_errors: e?.our_errors ?? 0,
        upstream_errors: e?.upstream_errors ?? 0,
        caller_errors: e?.caller_errors ?? 0,
        muted_errors: e?.muted_errors ?? 0,
        p50_latency_ms: l?.p50_latency_ms ?? null,
        p95_latency_ms: l?.p95_latency_ms ?? null,
      };
    })
    .sort((a, b) => b.calls - a.calls);
}

function clientCallsList(
  rows: readonly ({ client: string; probe: number | null } & WindowCuts)[],
  col: "c30" | "c7" | "c1"
): ClientCalls[] {
  const rev = REVENUE_COL[col];
  return rows
    .filter((r) => (r[col] ?? 0) > 0)
    .map((r) => ({ client: r.client, calls: r[col], probe: !!r.probe, revenue: roundUsdc(r[rev] ?? 0) }))
    .sort((a, b) => b.calls - a.calls);
}

function roundUsdc(v: number): number {
  return Math.round(v * 1e6) / 1e6;
}

export async function dashboardBefore(
  db: D1Database,
  includeInternal: boolean,
  kv?: KVNamespace,
  canaryFetch?: CanaryFetch
) {
  const now = Date.now();
  const since30 = now - MS_30D;
  const since365 = now - MS_365D;
  const since7 = now - MS_7D;
  const since1 = now - MS_24H;
  /** Fase B2 — las series crudas empiezan en el inicio del dia UTC de since7; antes, analytics_daily. */
  const rawSeriesFrom = Math.floor(since7 / 86400000) * 86400000;
  /** Orden fijo de las ventanas en cada consulta con tres cortes: 30 d (la propia WHERE), 7 d, 24 h. */
  const WINDOW_SINCE: Record<WindowKey, number> = { d30: since30, d7: since7, h24: since1 };
  const WINDOW_COL: Record<WindowKey, "c30" | "c7" | "c1"> = { d30: "c30", d7: "c7", h24: "c1" };
  // Own dev/testing traffic (internal = 1) is excluded by default — the panel
  // measures real external demand. Directory/registry probes (Fase 24.6) are
  // bundled into the same toggle: real signal is what ?include_internal=1
  // is for, and a probe scraping the catalog isn't demand either. Constant
  // string, never user input.
  const internalFilter = includeInternal
    ? ""
    : ` AND internal = 0${NON_PROBE_SQL}`;
  // Fase 25.17 — las dos consultas que REPARTEN probe vs real (connects y
  // calls por cliente) no excluyen los escaners: devuelven `probe` por fila. El
  // toggle de "trafico interno" sigue mandando sobre internal.
  const internalOnlyFilter = includeInternal ? "" : " AND internal = 0";

  const [
    summary,
    topTools,
    payBreakdown,
    creditPurchasesSummary,
    creditPurchases,
    creditLiability,
    seriesRows,
    seriesDailyRows,
    agentRows,
    recentErrors,
    errorRows,
    latencyRows,
    connectRows,
    callsByClient,
    sessionRows,
    directoryStatsLatest,
    paywallFunnels,
    oldestEvent,
    lastEvent,
    healthWindow,
    cronStatuses,
  ] = await Promise.all([
      // Fase 25.15 — tres cortes sobre las mismas filas (ver WindowKey).
      // payers = identificados (wallet/cuenta); los anonimos van aparte.
      db
        .prepare(
          `SELECT count(*) AS c30, SUM(ts >= ?) AS c7, SUM(ts >= ?) AS c1,
                  COALESCE(sum(CASE WHEN payment_type NOT IN (${DEPOSIT_TYPES_SQL}) THEN revenue_usdc ELSE 0 END), 0) AS r30,
                  COALESCE(sum(CASE WHEN ts >= ? AND payment_type NOT IN (${DEPOSIT_TYPES_SQL}) THEN revenue_usdc ELSE 0 END), 0) AS r7,
                  COALESCE(sum(CASE WHEN ts >= ? AND payment_type NOT IN (${DEPOSIT_TYPES_SQL}) THEN revenue_usdc ELSE 0 END), 0) AS r1,
                  count(DISTINCT CASE WHEN payer NOT LIKE 'anon%' THEN payer END) AS p30,
                  count(DISTINCT CASE WHEN ts >= ? AND payer NOT LIKE 'anon%' THEN payer END) AS p7,
                  count(DISTINCT CASE WHEN ts >= ? AND payer NOT LIKE 'anon%' THEN payer END) AS p1
           FROM analytics_events
           WHERE ts >= ? AND payment_type != 'connect'${internalFilter}`
        )
        .bind(since7, since1, since7, since1, since7, since1, since30)
        .first<{ c30: number; c7: number; c1: number; r30: number; r7: number; r1: number; p30: number; p7: number; p1: number }>(),

      // Fase 25.18 — la misma consulta trae ademas, por tool y ventana, las
      // llamadas EJECUTADAS (las que tocaron al proveedor) y la suma de
      // cogs_usdc registrado: mismas filas leidas, sin consulta nueva (cogs.ts).
      // El dia UTC en la clave da ademas la serie diaria de cada tool (by_day);
      // foldDays recompone la fila por tool. D1 cobra las filas leidas, no los
      // grupos que salen: el coste es el mismo.
      db
        .prepare(
          `SELECT tool_name AS tool,
                  SUM(${EXECUTED_SQL}) AS e30,
                  SUM(ts >= ? AND ${EXECUTED_SQL}) AS e7,
                  SUM(ts >= ? AND ${EXECUTED_SQL}) AS e1,
                  COALESCE(SUM(CASE WHEN ${EXECUTED_SQL} THEN cogs_usdc END), 0) AS g30,
                  COALESCE(SUM(CASE WHEN ts >= ? AND ${EXECUTED_SQL} THEN cogs_usdc END), 0) AS g7,
                  COALESCE(SUM(CASE WHEN ts >= ? AND ${EXECUTED_SQL} THEN cogs_usdc END), 0) AS g1,
                  ts / ${DAY_MS} AS day, ${WINDOW_CUTS_SQL}
           FROM analytics_events
           WHERE ts >= ? AND payment_type != 'connect'${internalFilter}
           GROUP BY tool_name, ts / ${DAY_MS}`
        )
        .bind(since7, since1, since7, since1, since7, since1, since7, since1, since30)
        .all<{ day: number } & WindowCuts & ToolCogsRow>(),

      // 402_rejected is split into a benign "no wallet yet" handshake
      // (detail = no_payment_payload) vs. a real payment-verification failure,
      // so the panel doesn't conflate normal x402 discovery with lost revenue.
      // "connect" (Fase 24, one per MCP initialize) is a connection event, not
      // a tool-call payment outcome — excluded from this chart too.
      db
        .prepare(
          `SELECT
             CASE
               WHEN payment_type = '402_rejected' AND (detail IS NULL OR detail = 'no_payment_payload')
                 THEN '402_no_wallet'
               WHEN payment_type = '402_rejected'
                 THEN '402_pay_failed'
               ELSE payment_type
             END AS type,
             count(*) AS c30, SUM(ts >= ?) AS c7, SUM(ts >= ?) AS c1
           FROM analytics_events
           WHERE ts >= ? AND payment_type != 'connect'${internalFilter}
           GROUP BY type`
        )
        .bind(since7, since1, since30)
        .all<{ type: string; c30: number; c7: number; c1: number }>(),

      // Fase 24.7 — cash purchases split by rail. Replays (Polar webhook
      // redelivery, guarded by polar_orders PK — see fiat/order-paid.ts) log
      // revenue_usdc = 0 with detail starting "replay", excluded here so a
      // retried delivery doesn't inflate the purchase count.
      db
        .prepare(
          `SELECT CASE WHEN payment_type = 'fiat_deposit_success' THEN 'fiat' ELSE 'crypto' END AS rail,
                  count(*) AS cnt,
                  COALESCE(sum(revenue_usdc), 0) AS total
           FROM analytics_events
           WHERE payment_type IN (${DEPOSIT_TYPES_SQL})
             AND ts >= ? AND (detail IS NULL OR detail NOT LIKE 'replay%')${internalFilter}
           GROUP BY rail`
        )
        .bind(since30)
        .all<{ rail: "crypto" | "fiat"; cnt: number; total: number }>(),

      // Fase 24.7 — individual purchase log, both rails, wider window (cash
      // events are rare and valuable — 30d would hide most of them).
      db
        .prepare(
          `SELECT ts, payment_type AS type, payer, revenue_usdc AS amount, detail
           FROM analytics_events
           WHERE payment_type IN (${DEPOSIT_TYPES_SQL}) AND ts >= ?${internalFilter}
           ORDER BY ts DESC
           LIMIT 100`
        )
        .bind(since365)
        .all<{ ts: number; type: string; payer: string; amount: number; detail: string | null }>(),

      // Fase 24.7 — credit liability straight from the source-of-truth
      // balances table (see migrations/0001_prepaid.sql), not derived from
      // events: outstanding = money already charged but not yet consumed.
      db
        .prepare(
          `SELECT COALESCE(sum(balance_micro), 0) / 1e6 AS outstanding,
                  COALESCE(sum(total_deposited_micro), 0) / 1e6 AS lifetime_purchased,
                  COALESCE(sum(total_spent_micro), 0) / 1e6 AS lifetime_consumed,
                  count(*) AS accounts
           FROM balances`
        )
        .first<{ outstanding: number; lifetime_purchased: number; lifetime_consumed: number; accounts: number }>(),

      // Fase 25.17 — UNA consulta para las cuatro series temporales; Fase B2 —
      // ya no a 365 d. Las filas crudas (en orden de ts por el indice cubriente
      // idx_ae_noconnect_cover, sin sorter ni salto a la tabla) cubren desde el
      // inicio del dia UTC de since7 (<= 8 dias, ~2,3 k filas): las dos series de
      // media hora (7 d) y los ultimos dias completos de calls/revenue por dia,
      // con el dia en curso siempre al dia. El resto de calls_by_day /
      // revenue_by_day sale de analytics_daily (query de abajo). Los cubos se
      // hacen en JS (rollupSeries). `.raw()` devuelve arrays.
      db
        .prepare(
          `SELECT ts, revenue_usdc, payment_type IN (${DEPOSIT_TYPES_SQL}) AS dep
           FROM analytics_events
           WHERE ts >= ? AND payment_type != 'connect'${internalFilter}
           ORDER BY ts ASC`
        )
        .bind(rawSeriesFrom)
        .raw<[number, number, number]>(),

      // Fase B2 — dias de 365 d hasta el inicio de las filas crudas, del resumen
      // diario (rellena el cron: src/analytics/daily.ts). Como mucho 4 filas por
      // dia (internal x probe); el toggle decide cuales: por defecto solo
      // internal = 0 y probe = 0, igual que internalFilter.
      db
        .prepare(
          `SELECT day, calls, revenue_usdc
           FROM analytics_daily
           WHERE day >= ? AND day < ?${includeInternal ? "" : " AND internal = 0 AND probe = 0"}`
        )
        .bind(dayLabel(since365), dayLabel(rawSeriesFrom))
        .raw<[string, number, number]>(),

      // Fase 25.1 (fixed 2026-07-18) — distinct anonymous agents, and Fase
      // 24.7 retention (agents seen both this week and last). Two opposing
      // distortions to correct at once: (a) the Anthropic egress rotates IPs
      // *within one MCP session*, so one agent logs several anon:<hash>
      // payers (session 477838cd…, 2026-07-17: one Claude agent, 4 payers);
      // (b) one agent opens MANY sessions (a scanner opened ~40 in a minute),
      // so grouping by session — the first 25.1 attempt — counted sessions,
      // not agents, and reported 1.4k where there were 5. Fix: two-step
      // canonicalization (see canonicalAgents): each session gets an anchor
      // (MIN(payer) within it); each payer canonicalizes to the smallest
      // anchor across its sessions. Sessionless rows fall back to the raw payer.
      //
      // Fase 25.17 — ese calculo vivia en dos CTE de SQL (anonAgents y
      // returningAgents: 32 k y 9 k filas leidas) que re-evaluaban la misma
      // CTE tres veces cada una. Ahora es UNA lectura de (payer, sesion, ts) de
      // 30 d (~5 k filas) y la canonicalizacion se hace en JS, con el mismo
      // resultado (verificado contra D1 real: c30/c7/c1 y n identicos).
      db
        .prepare(
          `SELECT payer, NULLIF(session_id, '') AS sid, ts
           FROM analytics_events
           WHERE ts >= ? AND payment_type != 'connect' AND payer != 'anon'${internalFilter}`
        )
        .bind(since30)
        .raw<[string, string | null, number]>(),

      // Fase 25.15 — el log de fallos: sin el handshake 402 sin wallet (es
      // Payment mix), con client_name ademas del UA crudo.
      db
        .prepare(
          `SELECT ts, tool_name AS tool, payment_type AS type, payer, client_name, client, detail
           FROM analytics_events
           WHERE ts >= ? AND payment_type IN (${LOGGED_FAILURE_TYPES_SQL})
             AND NOT (payment_type = '402_rejected' AND (detail IS NULL OR detail = 'no_payment_payload'))${internalFilter}
           ORDER BY ts DESC
           LIMIT 200`
        )
        .bind(since30)
        .all<{
          ts: number;
          tool: string;
          type: string;
          payer: string;
          client_name: string | null;
          client: string | null;
          detail: string | null;
        }>(),

      // Fase 24.6 / 25.15 — raw tool_error rows so isPagedToolError (shared
      // with error-alerts.ts) classifies each one in JS instead of
      // duplicating that regex/string logic as SQL LIKE patterns. SOLO
      // tool_error: durante un mes esta consulta traia todos los tipos de
      // pago y classifyToolError("no_payment_payload") caia en "internal",
      // asi que el panel pinto 59 fallos "nuestros" en 30 d que eran el
      // handshake normal de x402, mientras el pager sonaba 0 veces.
      db
        .prepare(
          `SELECT ts, tool_name AS tool, detail, payer, client_name, client
           FROM analytics_events
           WHERE ts >= ? AND payment_type = 'tool_error'${internalFilter}
           ORDER BY ts DESC
           LIMIT 20000`
        )
        .bind(since30)
        .all<ErrorRowIn>(),

      // Fase 24.6 — raw per-call latency rows for the per-tool p50/p95
      // breakdown below (computed in JS, same bounded-fetch pattern as the
      // session funnel). Fase 25.8: el p50/p95 GLOBAL sale tambien de aqui
      // (antes eran 4 consultas SQL aparte, la peor del panel). Fase 25.15:
      // con ts, para cortar por ventana en JS.
      db
        .prepare(
          `SELECT ts, tool_name AS tool, latency_ms
           FROM analytics_events
           WHERE ts >= ? AND payment_type != 'connect' AND latency_ms > 0${internalFilter}
           ORDER BY ts DESC
           LIMIT ${ROW_CAP}`
        )
        .bind(since30)
        .all<{ ts: number; tool: string; latency_ms: number }>(),

      // Fase 25.17 — connects por cliente, con `probe` por fila en vez de
      // excluir los escaners. Se agrupa en JS (rollupConnects), no con GROUP BY:
      // el GROUP BY de SQLite metia cada connect en un temp B-tree (x2 filas
      // leidas) y la ventana de 30 d son 27,6 k connects. Ahora el indice
      // cubriente idx_ae_pay_int_ts_cn_ua (payment_type, internal, ts,
      // client_name, client) los entrega en orden sin tocar la tabla: 1 fila
      // por connect de la ventana de SURFACE_WINDOW_DAYS. LIMIT de seguridad
      // ante una avalancha de un escaner (hoy ~13 k).
      db
        .prepare(
          `SELECT client_name, COALESCE(${IS_PROBE_SQL}, 0) AS probe, internal, ts
           FROM analytics_events
           WHERE ts >= ? AND payment_type = 'connect'${internalOnlyFilter}
           LIMIT 50000`
        )
        .bind(since7)
        .raw<[string | null, number, number, number]>(),

      // NOTE: GROUP BY the raw expressions, not their output aliases — grouping
      // by the alias mis-collapses rows in D1's SQLite (verified: all rows
      // landed in one bucket keyed by the first row's value). Fase 25.17: sin
      // NON_PROBE_SQL en el WHERE; `probe` sale como columna y como clave de
      // grupo, con lo que un cliente puede dar dos filas (su trafico real y el
      // que casa un patron de escaner por User-Agent).
      // De aqui salen tambien revenue_by_client (tenia consulta propia, sobre
      // las mismas filas, y sumaba los depositos como si fueran ingresos) y la
      // serie diaria de cada cliente.
      db
        .prepare(
          `SELECT COALESCE(client_name, 'unknown') AS client, COALESCE(${IS_PROBE_SQL}, 0) AS probe,
                  ts / ${DAY_MS} AS day, ${WINDOW_CUTS_SQL}
           FROM analytics_events
           WHERE ts >= ? AND payment_type != 'connect'${internalOnlyFilter}
           GROUP BY COALESCE(client_name, 'unknown'), COALESCE(${IS_PROBE_SQL}, 0), ts / ${DAY_MS}`
        )
        .bind(since7, since1, since7, since1, since30)
        .all<{ client: string; probe: number; day: number } & WindowCuts>(),

      // Raw per-session rows for the funnel below — session counts are small
      // at this stage of the product, so this is computed in JS rather than
      // a heavier SQL query. Cap protects against an unexpected volume spike.
      db
        .prepare(
          `SELECT session_id, COALESCE(client_name, 'unknown') AS client, tool_name AS tool,
                  payment_type AS type, revenue_usdc AS revenue
           FROM analytics_events
           WHERE ts >= ? AND session_id IS NOT NULL AND payment_type != 'connect'${internalFilter}
           LIMIT ${ROW_CAP}`
        )
        .bind(since30)
        .all<{ session_id: string; client: string; tool: string; type: string; revenue: number }>(),

      // Fase 25.3 — most recent snapshot per directory source (independent of
      // internalFilter/probe exclusion: this table only ever holds our own
      // scheduled snapshots, never caller-driven rows). Only sources snapshotted
      // in the last 30 days, so a retired one (Smithery, 2026-10-31) drops off
      // instead of showing its last figure forever.
      db
        .prepare(
          `SELECT source, use_count, MAX(ts) AS ts
           FROM directory_stats
           WHERE ts >= ?
           GROUP BY source`
        )
        .bind(since30)
        .all<{ source: string; use_count: number | null; ts: number }>(),

      paywallFunnelByWindow(db, since30, [since30, since7, since1], internalFilter),

      // Fase 25.15 — desde cuando hay datos (idx_ae_ts: una fila leida).
      db.prepare(`SELECT MIN(ts) AS ts FROM analytics_events`).first<{ ts: number | null }>(),

      // Fase 25.17 — salud. Ultimo evento de cualquier tipo (idx_ae_ts: una fila).
      db.prepare(`SELECT MAX(ts) AS ts FROM analytics_events`).first<{ ts: number | null }>(),
      // Misma consulta y misma ventana (6 h) que el cron de salud.
      loadHealthWindow(db, now),
      readCronStatuses(kv),
    ]);

  const series = rollupSeries(seriesRows, since7, seriesDailyRows);
  const agents = rollupAgents(agentRows, { d14: now - 2 * MS_7D, d7: since7, h24: since1 });
  const connectStats = rollupConnects(connectRows, since7);
  const s = summary ?? { c30: 0, c7: 0, c1: 0, r30: 0, r7: 0, r1: 0, p30: 0, p7: 0, p1: 0 };
  const liability = creditLiability ?? { outstanding: 0, lifetime_purchased: 0, lifetime_consumed: 0, accounts: 0 };

  // Fase 24.7 — purchases-by-rail rolls up as { crypto, fiat }, defaulting a
  // missing rail to zero (e.g. no fiat purchases in the window at all).
  const purchasedByRail = { crypto: { count: 0, total_usdc: 0 }, fiat: { count: 0, total_usdc: 0 } };
  for (const row of creditPurchasesSummary.results ?? []) {
    purchasedByRail[row.rail] = { count: row.cnt, total_usdc: row.total };
  }

  // Fase 24 — per-session funnel: connect -> >=1 call -> >=3 calls in one
  // family -> paid. Grouped by session_id first (a session belongs to one
  // client), then rolled up per client.
  interface SessionAgg {
    client: string;
    familyCounts: Record<string, number>;
    paid: boolean;
  }
  const sessions = new Map<string, SessionAgg>();
  for (const row of sessionRows.results ?? []) {
    let agg = sessions.get(row.session_id);
    if (!agg) {
      agg = { client: row.client, familyCounts: {}, paid: false };
      sessions.set(row.session_id, agg);
    }
    for (const familyId of TOOL_FAMILIES.get(row.tool) ?? []) {
      agg.familyCounts[familyId] = (agg.familyCounts[familyId] ?? 0) + 1;
    }
    if (row.revenue > 0) agg.paid = true;
  }
  const funnelByClient = new Map<
    string,
    { sessions: number; sessions_with_call: number; sessions_family_complete: number; sessions_paid: number }
  >();
  for (const agg of sessions.values()) {
    const bucket = funnelByClient.get(agg.client) ?? {
      sessions: 0,
      sessions_with_call: 0,
      sessions_family_complete: 0,
      sessions_paid: 0,
    };
    bucket.sessions += 1;
    const totalCalls = Object.values(agg.familyCounts).reduce((a, b) => a + b, 0);
    if (totalCalls >= 1) bucket.sessions_with_call += 1;
    if (Object.values(agg.familyCounts).some((n) => n >= 3)) bucket.sessions_family_complete += 1;
    if (agg.paid) bucket.sessions_paid += 1;
    funnelByClient.set(agg.client, bucket);
  }

  // Fase 25.15 — una WindowStats por corte, todas de las mismas filas.
  const toolDays = topTools.results ?? [];
  const clientDays = callsByClient.results ?? [];
  const toolRows = foldDays(toolDays, (r) => r.tool);
  const payRows = payBreakdown.results ?? [];
  const clientRows = foldDays(clientDays, (r) => `${r.probe ? 1 : 0}|${r.client}`);
  // topTools y el denominador del error_pct eran la MISMA consulta, ejecutada dos veces (14 k filas cada vez).
  const totalRows = toolRows;
  const errRows = errorRows.results ?? [];
  const latRows = latencyRows.results ?? [];
  const funnelByWindow: Record<WindowKey, { hit_payers: number; converted_payers: number }> = {
    d30: paywallFunnels[0],
    d7: paywallFunnels[1],
    h24: paywallFunnels[2],
  };
  const sumCol = { d30: { c: s.c30, r: s.r30, p: s.p30 }, d7: { c: s.c7, r: s.r7, p: s.p7 }, h24: { c: s.c1, r: s.r1, p: s.p1 } };
  const anonCol = { d30: agents.anon.c30, d7: agents.anon.c7, h24: agents.anon.c1 };
  const byWindow = {} as Record<WindowKey, WindowStats>;
  for (const w of WINDOW_KEYS) {
    const col = WINDOW_COL[w];
    const since = WINDOW_SINCE[w];
    const totals = new Map(totalRows.map((r) => [r.tool, r[col] ?? 0]));
    const latency = rollupLatency(latRows, since, Infinity);
    const errors = rollupErrorRates(errRows, totals, since, Infinity);
    byWindow[w] = {
      calls: sumCol[w].c ?? 0,
      revenue: sumCol[w].r ?? 0,
      unique_payers: sumCol[w].p ?? 0,
      unique_anon_agents: anonCol[w],
      ...latency,
      latency_by_tool: latency.latency_by_tool.slice(0, 10),
      top_tools: windowedList(toolRows, "tool", col, 10),
      payment_breakdown: windowedList(payRows, "type", col),
      calls_by_client: clientCallsList(clientRows, col),
      paywall_funnel: funnelByWindow[w],
      error_rate_by_tool: errors.slice(0, 10),
      cogs: cogsList(toolRows, col.slice(1) as "30" | "7" | "1"),
      tools: toolWindowRows(toolRows, col, errors, latency.latency_by_tool),
    };
  }
  const firstDay = Math.floor(since30 / DAY_MS);
  const realClientDays = clientDays.filter((r) => !r.probe);
  const byDay: ByDay = {
    days: Array.from({ length: Math.floor(now / DAY_MS) - firstDay + 1 }, (_, i) => dayLabel((firstDay + i) * DAY_MS)),
    tools: dailySeries(toolDays, (r) => r.tool, firstDay),
    clients: dailySeries(realClientDays, (r) => r.client, firstDay),
  };
  // Los escaneres solo cuentan con el trafico interno puesto, igual que internalFilter.
  const revenueByClient = new Map<string, number>();
  for (const r of clientRows) {
    if (r.probe && !includeInternal) continue;
    revenueByClient.set(r.client, (revenueByClient.get(r.client) ?? 0) + (r.r30 ?? 0));
  }
  const d30 = byWindow.d30;

  // Fase 25.19 — mismo canario que el cron, solo si alguna tool rota lo pide.
  const brokenTools = findBrokenTools(healthWindow);
  const canary = await canaryFor(brokenTools, canaryFetch);

  return {
    summary: {
      calls_30d: d30.calls,
      revenue_30d: d30.revenue,
      unique_payers_30d: d30.unique_payers,
      unique_anon_agents_30d: d30.unique_anon_agents,
      returning_agents_7d: agents.returning,
      avg_latency_ms: d30.avg_latency_ms,
      p50_latency_ms: d30.p50_latency_ms,
      p95_latency_ms: d30.p95_latency_ms,
    },
    ...series,
    top_tools: d30.top_tools,
    payment_breakdown: d30.payment_breakdown,
    credits: {
      purchased_30d: purchasedByRail,
      outstanding_usdc: liability.outstanding,
      lifetime_purchased_usdc: liability.lifetime_purchased,
      lifetime_consumed_usdc: liability.lifetime_consumed,
      accounts: liability.accounts,
    },
    credit_purchases: creditPurchases.results ?? [],
    recent_errors: (recentErrors.results ?? []).map((r) => ({
      ...r,
      class: loggedFailureClass(r.type, r.detail),
      paged: isPagedToolError({
        paymentType: r.type,
        detail: r.detail,
        payer: r.payer,
        clientName: r.client_name,
        client: r.client,
      }),
    })),
    error_rate_by_tool: d30.error_rate_by_tool,
    latency_by_tool: d30.latency_by_tool,
    directory_coverage: connectStats.directory_coverage,
    directory_stats: directoryStatsLatest.results ?? [],
    paywall_funnel: d30.paywall_funnel,
    surface: {
      connects_by_client: connectStats.connects_by_client,
      calls_by_client: d30.calls_by_client,
      revenue_by_client: Array.from(revenueByClient, ([client, revenue]) => ({ client, revenue: roundUsdc(revenue) })).sort(
        (a, b) => b.revenue - a.revenue
      ),
      funnel_by_client: Array.from(funnelByClient.entries()).map(([client, f]) => ({ client, ...f })),
    },
    by_window: byWindow,
    by_day: byDay,
    generated_at: now,
    retention: {
      events_days: ANALYTICS_RETENTION_DAYS,
      connect_days: CONNECT_RETENTION_DAYS,
      oldest_event_ts: oldestEvent?.ts ?? null,
      surface_days: SURFACE_WINDOW_DAYS,
    },
    health: {
      broken_tools: brokenTools.map((b) => ({ ...b, paged: brokenToolPages(b, canary) })),
      canary,
      last_event_ts: lastEvent?.ts ?? null,
      crons: cronStatuses,
    },
  };
}
