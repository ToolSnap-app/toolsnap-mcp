/**
 * Fase 25.18 — Analytics v2 (C): panel /analytics en ficheros propios.
 * Rediseno «Mesa, una grafica» (2026-12-27).
 *
 * Covers:
 *  - Las funciones puras de src/analytics/panel/panel-lib.js: formatos en
 *    castellano, el modelo que sale del payload, los puntos de la grafica con
 *    el tramo en curso, las semanas, el eje, la comparacion con dias enteros,
 *    la tendencia, la salud, el estado guardado y la respuesta del servidor.
 *  - El ensamblado (assemblePanel): CSS y JS en su sitio, sin la linea de
 *    import, sin `</script>` suelto.
 *  - Higiene del markup: ni `style=` inline ni `onclick=` (eventos delegados),
 *    `<th scope>` en las tablas, aria-pressed en los segmentados.
 *  - El payload de fixture (test/_support/dashboard-fixture.ts) tiene la forma
 *    de DashboardData que el panel espera.
 *
 * Pure logic — sin DOM. Run: npx tsx test/analytics-panel.ts
 */
import "./_support/text-modules.js";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import {
  SECTIONS, fmt, fmtUsd, fmtMs, fmtPct, fmtSigned, plural, esc, dayShort, dayLong, clock, when, shortId, listEs, detailDays,
  clientGroup, outcomeOf, buildModel, dailyOf, weekTrend, trendLabel, weekly, pointsFor, detailPoints, niceTop, periodTotal,
  changeLabel, healthSummary, sanitizeState, classifyDataResponse,
} from "../src/analytics/panel/panel-lib.js";
import { buildDashboardFixture } from "./_support/dashboard-fixture.js";
import { WINDOW_KEYS } from "../src/analytics/queries.js";

const { assemblePanel, PANEL_HTML } = await import("../src/analytics/panel.js");

let passed = 0;
let failed = 0;
function assert(name: string, condition: boolean, detail = ""): void {
  if (condition) {
    console.log(`  ✓  ${name}`);
    passed++;
  } else {
    console.log(`  ✗  ${name}${detail ? ` — ${detail}` : ""}`);
    failed++;
  }
}
const eq = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);
const sum = (rows: Array<{ value: number }>): number => rows.reduce((s, r) => s + r.value, 0);
const NB = "\u00a0";

// Un instante fijo (UTC) para que las series sean deterministas. En Madrid son las 12:17.
const NOW = Date.UTC(2026, 9, 20, 10, 17, 0); // martes 2026-10-20 10:17 UTC
const DAY = 86400000;
const HALF = 1800000;

console.log("formato");
assert("fmt con millares y sin dato", fmt(22068) === "22.068" && fmt(0) === "0" && fmt(null) === "sin dato", fmt(22068));
assert("fmtUsd: dos decimales, tres por debajo de 1 $, cuatro por debajo de un centavo", eq([1234.5, 0.165, 0.5, 0.0042, 0].map(fmtUsd), ["1234,50", "0,165", "0,50", "0,0042", "0"].map((x) => x + NB + "$")), [1234.5, 0.165, 0.5, 0.0042, 0].map(fmtUsd).join(" | "));
assert("fmtUsd negativo lleva el signo menos", fmtUsd(-0.2) === "−0,20" + NB + "$");
assert("fmtMs", eq([187, 1700, null].map(fmtMs), ["187" + NB + "ms", "1,7" + NB + "s", "sin dato"]));
assert("fmtPct no redondea a 0 lo que existe", eq([fmtPct(1, 3), fmtPct(3, 0), fmtPct(1, 900)], ["33" + NB + "%", "0" + NB + "%", "<1" + NB + "%"]));
assert("fmtSigned y plural", fmtSigned(12) === "+12" + NB + "%" && fmtSigned(-8) === "−8" + NB + "%" && plural(1, "fallo", "fallos") === "1 fallo" && plural(3, "fallo", "fallos") === "3 fallos");
assert("esc escapa lo que rompe el markup", esc(`<a href="x">'&`) === "&lt;a href=&quot;x&quot;&gt;&#39;&amp;");
assert("dias en castellano", dayShort("2026-12-26") === "26 dic" && dayLong("2026-12-26") === "sábado 26 dic");
assert("la hora es la de Madrid, en verano y en invierno", clock(NOW) === "12:17" && clock(Date.UTC(2026, 11, 27, 22, 7)) === "23:07");
assert("when: hoy, ayer y fecha", eq([NOW - HALF, NOW - DAY, NOW - 9 * DAY].map((t) => when(t, NOW)), ["hoy, 11:47", "ayer, 12:17", "11 oct, 12:17"]));
assert("when usa el dia de Madrid: las 22:30 UTC ya son el dia siguiente", when(Date.UTC(2026, 9, 19, 22, 30), NOW) === "hoy, 00:30");
assert("shortId recorta carteras y quita el prefijo de cuenta", shortId("0x1234567890abcdef1234567890abcdef12345678") === "0x12345678…5678" && shortId("account:corta") === "corta");
assert("listEs", listEs(["a"]) === "a" && listEs(["a", "b", "c"]) === "a, b y c");
assert("el detalle no pasa de 30 dias", eq([1, 7, 30, 90, 365].map(detailDays), [1, 7, 30, 30, 30]));

console.log("clientes y resultados");
assert("clientGroup", eq(["python-script", "toolsnap-local", "Anthropic/ClaudeAI", "node", "unknown"].map(clientGroup), ["script", "own", "assistant", "other", "other"]));
assert("outcomeOf junta los tipos de pago", eq(["free_tool", "prepaid", "tool_error", "deposit_success", "402_challenge", "algo_nuevo"].map(outcomeOf), ["free", "paid", "failed", "credit", "unpaid", "other"]));

console.log("modelo");
const fx = buildDashboardFixture(NOW);
const model = buildModel(fx);
assert("los dias son seguidos y acaban hoy", model.days[model.days.length - 1].day === "2026-10-20" && model.days.every((d, i, a) => i === 0 || Date.parse(d.day) - Date.parse(a[i - 1].day) === DAY));
assert("medias horas: 7 dias, la ultima en curso", model.halves.length === 336 && model.halves[335].ts === Math.floor(NOW / HALF) * HALF);
assert("los escaneres no salen como clientes y se cuentan aparte", model.windows[30].clients.every((c) => !fx.by_window.d30.calls_by_client.some((r) => r.probe && r.client === c.id)) && model.windows[30].scanners > 0);
assert("el coste de la ventana es la suma de sus herramientas", Math.abs(model.windows[30].cost - fx.by_window.d30.cogs.reduce((s, r) => s + r.cogs_usdc, 0)) < 1e-9 && model.windows[30].cost > 0);
assert("todas las herramientas de la ventana, no las diez primeras", model.windows[30].tools.length === fx.by_window.d30.tools.length);
const topTool = model.windows[30].tools[0].id;
assert("dailyOf: 30 dias que suman lo de by_day", dailyOf(model, "tools", topTool, "calls").length === 30 && dailyOf(model, "tools", topTool, "calls").reduce((s, v) => s + v, 0) === fx.by_day.tools[topTool].filter(([i]) => i >= 1).reduce((s, [, calls]) => s + calls, 0));
assert("dailyOf de quien no existe es todo ceros", dailyOf(model, "clients", "constructor", "calls").every((v) => v === 0));
const hostile = buildModel({ ...fx, by_day: { ...fx.by_day, clients: { constructor: [[30, 4, 0]] } } });
assert("un cliente llamado constructor se cuenta como cualquiera", dailyOf(hostile, "clients", "constructor", "calls")[29] === 4);
assert("un payload vacio no rompe el modelo", buildModel({ generated_at: NOW }).days.length === 30 && buildModel({ generated_at: NOW }).windows[30].tools.length === 0);

console.log("puntos de la grafica: solo el ultimo tramo esta en curso");
for (const days of [1, 7, 30, 90, 365]) {
  const points = pointsFor(model, days, "calls");
  assert(`${days}: el ultimo es parcial y los demas no`, points.length > 2 && points.every((p, i) => (i === points.length - 1) === (p.partial === true)));
}
const p1 = pointsFor(model, 1, "calls"), p7 = pointsFor(model, 7, "calls"), p30 = pointsFor(model, 30, "calls");
assert("24 h: 48 medias horas con la hora de Madrid", p1.length === 48 && p1[47].axis === "12:00" && p1[47].label === "a las 12:00", JSON.stringify(p1[47]));
const fromSlot = model.halves.findIndex((h) => clock(h.ts) === "18:00");
assert("7 dias: tramos de 6 h de Madrid que suman lo de sus medias horas; el primero, cortado, no sale", p7[0].label === "martes 13 oct, de 18 a 24 h" && fromSlot > 0 && sum(p7) === model.halves.slice(fromSlot).reduce((s, h) => s + h.calls, 0) && p7[p7.length - 1].label === "martes 20 oct, de 12 a 18 h", p7[p7.length - 1].label);
assert("7 dias: solo se marca el tramo que empieza el dia", p7.every((p) => p.tick === / de 0 a 6 h$/.test(p.label)));
assert("30 dias: 30 puntos y suman esos dias", p30.length === 30 && sum(p30) === model.days.slice(-30).reduce((s, d) => s + d.calls, 0));
assert("ingresos: la misma grafica con el otro dato", Math.abs(sum(pointsFor(model, 30, "revenue")) - model.days.slice(-30).reduce((s, d) => s + d.revenue, 0)) < 1e-9);
const wk = pointsFor(model, 90, "calls", 40);
assert("si no caben los dias, se juntan por semanas enteras y la de hoy sigue en curso", wk.length === 12 && wk[11].partial === true && wk[0].label.startsWith("semana del ") && sum(wk) === model.days.slice(-84).reduce((s, d) => s + d.calls, 0), String(wk.length));
const twoWeeks = weekly(Array.from({ length: 16 }, (_, i) => ({ value: i, axis: "a" + i, label: "", short: "s" + i, tick: i === 11 })));
assert("weekly deja fuera los dias sueltos y escribe el mes en su semana", eq(twoWeeks, [{ value: 35, axis: "a2", label: "semana del s2", tick: false }, { value: 84, axis: "a11", label: "semana del s9", tick: true }]), JSON.stringify(twoWeeks));
const dp = detailPoints(model, "tools", topTool, "calls");
assert("la ficha: 30 dias y hoy en curso", dp.length === 30 && dp[29].partial === true && !("partial" in dp[28]) && dp[29].axis === "20 oct");
assert("niceTop: con llamadas, la mitad del eje tambien es un entero", [1, 2, 3, 5, 7, 9, 13, 37, 120, 4600].every((v) => { const t = niceTop(v, true); return t >= v && Number.isInteger(t / 2); }), [1, 2, 3, 5, 7, 9, 13, 37, 120, 4600].map((v) => niceTop(v, true)).join());
assert("niceTop: con dinero, sin ruido de coma flotante y con algo que ensenar a cero", niceTop(0.08, false) >= 0.08 && niceTop(0.08, false) < 0.0801 && niceTop(0, false) > 0);

console.log("comparaciones con dias enteros");
const flat = buildModel({ generated_at: NOW, by_window: { d7: { calls: 61 } }, calls_by_day: Array.from({ length: 20 }, (_, i) => ({ day: new Date(NOW - i * DAY).toISOString().slice(0, 10), calls: i === 0 ? 1 : 10 })) });
const t7 = periodTotal(flat, 7, "calls");
assert("la cifra incluye hoy y el cambio lo deja fuera (10 al dia y hoy 1: igual, no cae)", t7.value === 61 && t7.current === 70 && t7.previous === 70 && changeLabel(t7, "calls").text === "igual que los 7 días anteriores", JSON.stringify(t7));
assert("sin historia para comparar, dice desde cuando hay datos", eq(changeLabel(periodTotal(flat, 90, "calls"), "calls"), { strong: "", text: "desde el " + dayShort(flat.days[0].day) }));
const change = (current: number, previous: number, metric = "calls") => changeLabel({ value: current, current, previous, base: "los 7 días anteriores" }, metric);
assert("changeLabel: sube, baja y veces", eq([change(112, 100), change(80, 100), change(870, 100), change(870, 100, "revenue")].map((c) => `${c.strong} ${c.text}`), ["+12" + NB + "% frente a los 7 días anteriores", "−20" + NB + "% frente a los 7 días anteriores", "8,7 veces las de los 7 días anteriores", "8,7 veces los de los 7 días anteriores"]));
assert("changeLabel sin base no inventa un porcentaje", change(5, 0).text === "nada en los 7 días anteriores" && change(0, 0).text === "tampoco hubo antes");
const steady = weekTrend([...Array(29).fill(10), 1]);
assert("weekTrend no cuenta hoy", steady.recent === 10 && steady.before === 10 && trendLabel(steady).text === "0" + NB + "%");
assert("trendLabel: veces, nuevo y sin cambio", trendLabel(weekTrend([...Array(22).fill(10), ...Array(7).fill(39), 0])).text === "×3,9" && trendLabel(weekTrend([...Array(22).fill(0), ...Array(7).fill(2), 0])).text === "nuevo" && trendLabel(weekTrend(Array(30).fill(0))).text === "sin cambio");
assert("quien llega hoy por primera vez es nuevo, no «sin cambio»", trendLabel(weekTrend([...Array(29).fill(0), 3])).text === "nuevo");

console.log("salud y estado");
const okH = healthSummary({ broken_tools: [], last_event_ts: NOW - 60000, crons: [{ name: "health", last_ok_ts: NOW, last_error: null, last_error_ts: null, muted: false }] }, NOW);
assert("salud ok, con la ultima marca de cada tarea", okH.ok && okH.problems.length === 0 && okH.cronOk === "health: hoy, 12:17", okH.cronOk);
assert("sin datos de salud no se da por buena", healthSummary(undefined, NOW).ok === false);
const badH = healthSummary({
  broken_tools: [{ tool: "screenshot_url", total: 9, errors: 8, pct: 89, payers: 4, topDetail: "quota" }],
  last_event_ts: NOW - 4 * 3600000,
  crons: [
    { name: "usage-alerts", last_ok_ts: NOW - DAY, last_error: "D1 down", last_error_ts: NOW - 1000, muted: false },
    { name: "x-agent-metrics", last_ok_ts: null, last_error: "402", last_error_ts: NOW - 1000, muted: true },
    { name: "recovered", last_ok_ts: NOW, last_error: "old", last_error_ts: NOW - 5000, muted: false },
  ],
}, NOW);
assert("salud con problemas: herramienta rota, silencio y tarea (la recuperada no, la silenciada va a notas)", !badH.ok && eq(badH.problems.map((p) => p.kind), ["tool", "silence", "cron"]) && badH.problems[0].tool === "screenshot_url" && badH.notes.length === 1, JSON.stringify(badH));
// Fase 25.19 — una tool "rota" que el canario desmiente es nota, no problema; si el canario falla, el problema lo dice.
const suspect = { tool: "fetch_extract", total: 7, errors: 7, pct: 100, payers: 3, topDetail: "Fetch failed: HTTP 403 Forbidden", kinds: "caller+upstream" };
const canOk = { broken_tools: [{ ...suspect, paged: false }], canary: { ok: true, detail: "robots.txt" }, last_event_ts: NOW - 60000, crons: [] };
const canH = healthSummary(canOk, NOW);
assert("canario OK: la herramienta va a notas y la salud sigue bien", canH.ok && canH.problems.length === 0 && canH.notes.length === 1 && /no por nosotros/.test(canH.notes[0]), JSON.stringify(canH));
assert("lo que no avisa no sale como «Rota» en la tabla", !buildModel({ ...fx, health: canOk }).broken.has("fetch_extract") && buildModel({ ...fx, health: { ...canOk, broken_tools: [{ ...suspect, paged: true }] } }).broken.has("fetch_extract"));
const canBad = healthSummary({ broken_tools: [{ ...suspect, paged: true }], canary: { ok: false, detail: "robots.txt, HTTP 503" }, last_event_ts: NOW - 60000, crons: [] }, NOW);
assert("canario caido: el problema lo cuenta", !canBad.ok && canBad.problems.length === 1 && /La descarga de prueba también falla/.test(canBad.problems[0].detail), JSON.stringify(canBad));
const defaults = { days: 30, chart: "bar", metric: "calls", internal: false };
assert("sanitizeState acepta lo valido", eq(sanitizeState({ days: 7, chart: "line", metric: "revenue", internal: true }, defaults), { days: 7, chart: "line", metric: "revenue", internal: true }));
assert("sanitizeState: lo que guardaba el panel anterior no rompe nada", eq(sanitizeState({ days: 14, view: "line", tab: "logs", granularity: "2h", internal: "si", pagers: {} }, defaults), defaults) && eq(sanitizeState("nope", defaults), defaults) && eq(sanitizeState(null, defaults), defaults));

console.log("ensamblado e higiene del markup");
const dir = join(dirname(fileURLToPath(import.meta.url)), "../src/analytics/panel");
const [html, css, lib, app] = await Promise.all(["panel.html", "panel.css", "panel-lib.js", "panel.js"].map((f) => readFile(join(dir, f), "utf8")));
const page = assemblePanel(html, css, lib, app);
assert("PANEL_HTML es el ensamblado de los cuatro ficheros", PANEL_HTML === page);
assert("CSS inyectado en su hueco", page.includes("--font-ui:") && !page.includes("/*__PANEL_CSS__*/"));
assert("JS inyectado sin la linea de import", !/^\s*import\s*\{/m.test(page) && page.includes("function render(") && page.includes("export function fmt("));
assert("un unico <script type=\"module\"> y ningun </script> dentro del JS", page.match(/<script/g)?.length === 1 && page.match(/<\/script>/g)?.length === 1);
const markup = html + "\n" + app;
assert("sin style= inline en html ni js", !/\sstyle\s*=/.test(markup), (markup.match(/[^\n]*\sstyle\s*=[^\n]*/g) ?? []).slice(0, 3).join(" | "));
assert("sin onclick= ni otros on*= en el markup (eventos delegados)", !/\son[a-z]+\s*=/.test(markup), (markup.match(/[^\n]*\son[a-z]+\s*=[^\n]*/g) ?? []).slice(0, 3).join(" | "));
assert("las tablas llevan <th scope=\"col\">", (app.match(/<th scope="col"/g) ?? []).length >= 1 && !/<th(?=[\s>])(?! scope)/.test(app));
assert("los segmentados llevan aria-pressed", (html.match(/aria-pressed=/g) ?? []).length >= 7 && (app.match(/aria-pressed/g) ?? []).length >= 4);
assert("solo tema claro, en castellano (rediseno 2026-12-27)", !css.includes("prefers-color-scheme") && html.includes('name="color-scheme" content="light"') && html.includes('<html lang="es"'));
assert("cada enlace de la navegacion lleva a una seccion que existe", (html.match(/href="#([a-z]+)" data-view="([a-z]+)"/g) ?? []).length === 5 && [...html.matchAll(/href="#([a-z]+)" data-view="([a-z]+)"/g)].every(([, hash, view]) => (SECTIONS as Record<string, string>)[hash] === view));
assert("los iconos que se usan estan en el HTML", [...(html + app).matchAll(/(?:#i-|icon\(')([a-z-]+)/g)].every(([, name]) => html.includes(`id="i-${name}"`)));
assert("tipografia: nada de Inter / Space Grotesk / JetBrains Mono como voz de la casa", !/Inter|Space Grotesk|JetBrains/.test(css));
assert("sin em dashes en el texto visible del panel", !html.includes("—") && !/'[^'\n]*—[^'\n]*'/.test(app));
assert("sin glow ni sombras por defecto", !/text-shadow|backdrop-filter|blur\(|box-shadow:[^;]*\b0 0 \d+px/.test(css) && (css.match(/box-shadow/g) ?? []).length <= 2);
assert("todos los paneles del HTML se pintan en panel.js", (html.match(/data-panel="([a-z-]+)"/g) ?? []).map((m) => m.slice(12, -1)).every((name) => app.includes(`'${name}'`)));

console.log("dia parcial en el markup (fase 25.21)");
assert("panel.js dibuja el parcial: tramo discontinuo, punto hueco, barra a rayas y hora en el tooltip", app.includes("line-partial") && app.includes("partial-dot") && app.includes("' partial'") && app.includes("hasta las ") && css.includes(".line-partial") && css.includes(".partial-dot") && css.includes(".bar-mark.partial"));
assert("el ultimo valor anotado es el del ultimo punto completo (lastIdx)", app.includes("const lastIdx = hasPartial ? n - 2 : n - 1") && app.includes("series[lastIdx].value"));
assert("el tramo en curso se nombra «hoy» o «ahora» y nada mas", !/a medias|incompleto/.test(app + lib + html));
assert("el parcial no usa sombras ni glow en el CSS nuevo", !/partial[^\n]*(shadow|blur|drop-shadow)/.test(css));

console.log("respuesta de /analytics/data (fase 25.20: sesion de Access caducada)");
{
  const c = (res: Record<string, unknown>, body?: unknown) => classifyDataResponse(res, body);
  assert("302 de Access con redirect:'manual' (opaqueredirect, status 0) → expired", c({ type: "opaqueredirect", status: 0, ok: false, contentType: "" }).kind === "expired");
  assert("401 del Worker (sin cabecera de Access) → expired", c({ type: "basic", status: 401, ok: false, contentType: "application/json" }).kind === "expired");
  assert("200 con HTML (pagina de login) → expired", c({ type: "basic", status: 200, ok: true, contentType: "text/html; charset=utf-8" }).kind === "expired");
  const q = c({ type: "basic", status: 503, ok: false, contentType: "application/json" }, { error: "temporarily_unavailable", reason: "database quota", retry_after_utc: "2026-10-26T00:00:00.000Z" });
  assert("503 de la fase E con cuota → unavailable y dice hasta cuando, en hora de Madrid", q.kind === "unavailable" && /agotado/.test(q.message) && /01:00/.test(q.message), q.message);
  assert("503 sin cuerpo → unavailable generico", c({ type: "basic", status: 503, ok: false, contentType: "" }).kind === "unavailable");
  assert("502 → http con mensaje de D1", c({ type: "basic", status: 502, ok: false, contentType: "" }).message.startsWith("La base de datos no ha contestado"));
  assert("200 JSON con cuerpo → ok", c({ type: "basic", status: 200, ok: true, contentType: "application/json" }, { kpis: {} }).kind === "ok");
  assert("200 JSON sin cuerpo → http", c({ type: "basic", status: 200, ok: true, contentType: "application/json" }, null).kind === "http");
  assert("panel.js pide los datos con redirect:'manual'", /fetch\('\/analytics\/data'[^\n]*redirect: 'manual'/.test(app));
  assert("panel.js ofrece volver a entrar (boton delegado data-signin) y recarga en fresco", app.includes('data-signin="1"') && app.includes("ds.signin") && app.includes("RELOAD_FRESH_KEY") && app.includes("location.reload()"));
  assert("panel.js no recarga en bucle: la recarga automatica exige !reloadedForSession", app.includes("force === true && !reloadedForSession") && app.includes("reloadedForSession = reloadFresh"));
}

console.log("fixture con la forma de DashboardData");
assert("fixture: tres ventanas con cogs y la lista completa de herramientas", WINDOW_KEYS.every((k) => Array.isArray(fx.by_window[k].cogs) && Array.isArray(fx.by_window[k].top_tools) && Array.isArray(fx.by_window[k].tools)));
assert("fixture: cogs solo con tools > 0, ordenado desc", fx.by_window.d30.cogs.length > 0 && fx.by_window.d30.cogs.every((r) => r.cogs_usdc > 0) && fx.by_window.d30.cogs.every((r, i, a) => i === 0 || a[i - 1].cogs_usdc >= r.cogs_usdc));
assert("fixture: calls_by_client lleva probe", fx.by_window.d30.calls_by_client.some((r) => r.probe === true) && fx.surface.connects_by_client.some((r) => r.probe === true));
assert("fixture: health y retention presentes", fx.health.crons.length > 0 && fx.retention.surface_days === 7);
const empty = buildDashboardFixture(NOW, { scenario: "empty" });
assert("fixture vacio: sin COGS ni errores", empty.by_window.d30.cogs.length === 0 && empty.recent_errors.length === 0 && buildModel(empty).windows[30].cost === 0);

console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
