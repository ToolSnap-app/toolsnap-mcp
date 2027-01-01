// Funciones puras del panel /analytics: formatos en castellano, el modelo que
// sale del payload, los puntos de las graficas y los textos que se calculan.
// Sin DOM y sin estado: test/analytics-panel.ts las importa tal cual con tsx.
// panel.ts las inyecta junto con panel.js en un unico script inline (type module).

export const PERIODS = [1, 7, 30, 90, 365];
/** Direccion de cada seccion (#herramientas) -> nombre interno. */
export const SECTIONS = { herramientas: 'tools', clientes: 'clients', fallos: 'failures', compras: 'purchases', directorios: 'directories' };
/** Dias que cubre el detalle de cada herramienta y cliente. */
export const DETAIL_DAYS = 30;
const DAY_MS = 86400000;
const HALF_HOUR_MS = 1800000;
const TZ = 'Europe/Madrid';
const NB = '\u00a0';
const MONTHS = ['ene', 'feb', 'mar', 'abr', 'may', 'jun', 'jul', 'ago', 'sep', 'oct', 'nov', 'dic'];
const WEEKDAYS = ['domingo', 'lunes', 'martes', 'miércoles', 'jueves', 'viernes', 'sábado'];

// ---------------------------------------------------------------------------
// Formato
// ---------------------------------------------------------------------------

/** Entero con separador de millares: 22.068. */
export function fmt(n) {
  const v = Number(n);
  return n === undefined || n === null || Number.isNaN(v) ? 'sin dato' : Math.round(v).toLocaleString('es-ES');
}

/** Dolares: 0,165 $. Hasta 3 decimales por debajo de 1 $ y hasta 4 por debajo de un centavo. */
export function fmtUsd(n) {
  const v = Number(n);
  if (n === undefined || n === null || Number.isNaN(v)) return 'sin dato';
  const abs = Math.abs(v);
  if (abs < 0.00005) return '0' + NB + '$';
  const text = abs.toLocaleString('es-ES', { minimumFractionDigits: 2, maximumFractionDigits: abs < 0.01 ? 4 : abs < 1 ? 3 : 2 });
  return (v < 0 ? '−' : '') + text + NB + '$';
}

export function fmtMs(ms) {
  if (ms === undefined || ms === null) return 'sin dato';
  const v = Number(ms);
  return v >= 1000 ? (v / 1000).toLocaleString('es-ES', { maximumFractionDigits: 1 }) + NB + 's' : Math.round(v) + NB + 'ms';
}

/** Porcentaje entero; lo que no llega al 1 % se dice, no se redondea a 0. */
export function fmtPct(num, den) {
  if (!den || !num) return '0' + NB + '%';
  if (num / den < 0.01) return '<1' + NB + '%';
  return Math.round((num / den) * 100) + NB + '%';
}

/** +12 % / −8 % / 0 %. */
export function fmtSigned(pct) {
  return (pct > 0 ? '+' : pct < 0 ? '−' : '') + Math.abs(pct) + NB + '%';
}

export function plural(n, one, many) {
  return fmt(n) + ' ' + (n === 1 ? one : many);
}

export function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}

/** '2026-12-26' -> '26 dic'. */
export function dayShort(day) {
  const d = new Date(day);
  return d.getUTCDate() + ' ' + MONTHS[d.getUTCMonth()];
}
/** '2026-12-26' -> 'sábado 26 dic'. */
export function dayLong(day) {
  return WEEKDAYS[new Date(day).getUTCDay()] + ' ' + dayShort(day);
}
export function clock(ts) {
  return new Date(ts).toLocaleTimeString('es-ES', { hour: '2-digit', minute: '2-digit', timeZone: TZ });
}
/** Dia de Madrid como 'AAAA-MM-DD': con el dia UTC, lo de pasada la medianoche salia con la fecha anterior. */
export function madridDay(ts) {
  return new Date(ts).toLocaleDateString('sv-SE', { timeZone: TZ });
}
/** 'hoy, 14:32' · 'ayer, 09:10' · '19 dic, 12:04'. */
export function when(ts, now) {
  if (ts === undefined || ts === null) return 'sin fecha';
  const day = madridDay(ts);
  const label = day === madridDay(now) ? 'hoy' : day === madridDay(now - DAY_MS) ? 'ayer' : dayShort(day);
  return label + ', ' + clock(ts);
}

/** Cartera o cuenta recortada para la tabla; el valor entero va en el title. */
export function shortId(payer) {
  const s = String(payer ?? '').replace(/^account:/, '');
  return s.length > 16 ? s.slice(0, 10) + '…' + s.slice(-4) : s;
}

/** 'a, b y c'. */
export function listEs(items) {
  return items.length < 2 ? items.join('') : items.slice(0, -1).join(', ') + ' y ' + items[items.length - 1];
}

export function periodLabel(days) {
  return { 1: '24 horas', 7: '7 días', 30: '30 días', 90: '90 días', 365: '1 año' }[days];
}
/** Dias que ensenan las tablas: el detalle no pasa de 30. */
export function detailDays(days) {
  return Math.min(days, DETAIL_DAYS);
}

// ---------------------------------------------------------------------------
// Modelo: el payload de /analytics/data en la forma que usan las vistas
// ---------------------------------------------------------------------------

/** De quien es un cliente, por el nombre con el que se presenta. */
export function clientGroup(name) {
  if (name === 'python-script') return 'script';
  if (/^toolsnap/i.test(name)) return 'own';
  if (/claude|anthropic|openai|chatgpt|codex|gemini|cursor|copilot|windsurf|antigravity|perplexity|smithery connect/i.test(name)) return 'assistant';
  return 'other';
}

/** Tipo de pago guardado -> como acabo la llamada. */
export function outcomeOf(type) {
  if (type === 'free_tool') return 'free';
  if (['x402_paid', 'x402', 'x402_free_first', 'prepaid', 'api_key', 'oauth'].includes(type)) return 'paid';
  if (['tool_error', 'settle_failed', '402_pay_failed', 'deposit_failed', 'fiat_deposit_failed'].includes(type)) return 'failed';
  if (['deposit_success', 'fiat_deposit_success'].includes(type)) return 'credit';
  if (/^402_|_rejected$|_insufficient$/.test(type)) return 'unpaid';
  return 'other';
}

function windowModel(w) {
  const src = w || {};
  const cogs = new Map((src.cogs || []).map((r) => [r.tool, Number(r.cogs_usdc) || 0]));
  const clients = src.calls_by_client || [];
  const outcomes = new Map();
  for (const r of src.payment_breakdown || []) {
    const key = outcomeOf(r.type);
    const row = outcomes.get(key) || { id: key, calls: 0, types: [] };
    row.calls += r.calls;
    row.types.push(r.type + ': ' + r.calls);
    outcomes.set(key, row);
  }
  return {
    calls: src.calls || 0,
    revenue: src.revenue || 0,
    agents: (src.unique_payers || 0) + (src.unique_anon_agents || 0),
    p50: src.p50_latency_ms || 0,
    p95: src.p95_latency_ms || 0,
    paywall: src.paywall_funnel || { hit_payers: 0, converted_payers: 0 },
    cost: Array.from(cogs.values()).reduce((s, v) => s + v, 0),
    tools: (src.tools || []).map((t) => ({
      id: t.tool, calls: t.calls, revenue: t.revenue || 0, cost: cogs.get(t.tool) || 0,
      ours: t.our_errors || 0, site: t.upstream_errors || 0, agent: t.caller_errors || 0, muted: t.muted_errors || 0,
      p50: t.p50_latency_ms ?? null, p95: t.p95_latency_ms ?? null,
    })),
    clients: clients.filter((c) => !c.probe).map((c) => ({ id: c.client, calls: c.calls, revenue: c.revenue || 0, group: clientGroup(c.client) })),
    scanners: clients.filter((c) => c.probe).reduce((s, c) => s + c.calls, 0),
    outcomes: Array.from(outcomes.values()).sort((a, b) => b.calls - a.calls),
  };
}

/** Aviso de que falta algo por contar; '' si esta todo. Los totales y la grafica por dias salen del resumen diario y no se quedan cortos. */
export function coverageNotice(d) {
  const from = d.summary && d.summary.incomplete_before_ts;
  const parts = [];
  if (from) parts.push('Hay más llamadas de las que el panel puede leer de una vez: el detalle por herramienta, cliente y agente solo cuenta desde el ' + dayShort(madridDay(from)) + ' a las ' + clock(from) + '.');
  if (d.surface && d.surface.connects_capped) parts.push('Hay más conexiones de las que el panel puede leer de una vez: las de la última semana se quedan cortas.');
  return parts.join(' ');
}

export function buildModel(d) {
  const now = Number(d.generated_at) || Date.now();
  const calls = new Map((d.calls_by_day || []).map((r) => [r.day, r.calls]));
  const revenue = new Map((d.revenue_by_day || []).map((r) => [r.day, r.revenue]));
  const today = Math.floor(now / DAY_MS) * DAY_MS;
  let first = today - (DETAIL_DAYS - 1) * DAY_MS;
  for (const day of calls.keys()) first = Math.min(first, Date.parse(day));
  const days = [];
  for (let t = first; t <= today; t += DAY_MS) {
    const day = new Date(t).toISOString().slice(0, 10);
    days.push({ day, calls: calls.get(day) || 0, revenue: revenue.get(day) || 0 });
  }
  const hCalls = new Map((d.calls_by_halfhour || []).map((r) => [Number(r.ts), r.calls]));
  const hRevenue = new Map((d.revenue_by_halfhour || []).map((r) => [Number(r.ts), r.revenue]));
  const halves = [];
  const lastHalf = Math.floor(now / HALF_HOUR_MS) * HALF_HOUR_MS;
  for (let t = lastHalf - 7 * DAY_MS + HALF_HOUR_MS; t <= lastHalf; t += HALF_HOUR_MS) {
    halves.push({ ts: t, calls: hCalls.get(t) || 0, revenue: hRevenue.get(t) || 0 });
  }
  const byWindow = d.by_window || {};
  const byDay = d.by_day || { days: [], tools: {}, clients: {} };
  const surface = d.surface || {};
  return {
    now, days, halves,
    windows: { 1: windowModel(byWindow.h24), 7: windowModel(byWindow.d7), 30: windowModel(byWindow.d30) },
    // Map y no objeto: la clave es el nombre que manda el cliente, y 'constructor' es un nombre posible.
    daily: { days: byDay.days || [], tools: new Map(Object.entries(byDay.tools || {})), clients: new Map(Object.entries(byDay.clients || {})) },
    sessions: new Map((surface.funnel_by_client || []).map((f) => [f.client, f])),
    connects: new Map((surface.connects_by_client || []).filter((c) => !c.probe).map((c) => [c.client, c.connects])),
    returning: (d.summary && d.summary.returning_agents_7d) || 0,
    failures: (d.recent_errors || []).map((e) => ({
      ts: e.ts, tool: e.tool, type: e.type, kind: e.class === 'internal' && !e.paged ? 'muted' : e.class,
      client: e.client_name || 'unknown', clientLabel: e.client_name || (e.client || '').slice(0, 40) || 'sin nombre',
      payer: e.payer || '', detail: e.detail || e.type,
    })),
    purchases: (d.credit_purchases || []).map((c) => ({
      ts: c.ts, via: c.type.startsWith('fiat') ? 'tarjeta' : 'cripto', payer: c.payer || '', amount: c.amount || 0, note: c.detail || '',
      replay: (c.detail || '').startsWith('replay'),
    })),
    credits: d.credits || null,
    directories: (d.directory_coverage || []).map((c) => ({ id: c.client, connects: c.hits, seen: c.last_seen })),
    listings: d.directory_stats || [],
    health: healthSummary(d.health, now),
    broken: new Set(((d.health && d.health.broken_tools) || []).filter((b) => b.paged !== false).map((b) => b.tool)),
  };
}

/** Los ultimos 30 dias UTC de una herramienta o un cliente ('tools' | 'clients'); el ultimo es hoy, en curso. */
export function dailyOf(model, kind, id, metric) {
  const out = new Array(DETAIL_DAYS).fill(0);
  const shift = model.daily.days.length - DETAIL_DAYS;
  for (const [i, calls, revenue] of model.daily[kind].get(id) || []) {
    if (i - shift >= 0) out[i - shift] = metric === 'revenue' ? revenue : calls;
  }
  return out;
}

/** Media diaria de los ultimos 7 dias completos frente a la de los 22 anteriores. ratio null = antes no habia. */
export function weekTrend(series) {
  const full = series.slice(0, -1);
  const mean = (a) => (a.length ? a.reduce((s, v) => s + v, 0) / a.length : 0);
  const recent = mean(full.slice(-7)), before = mean(full.slice(0, -7));
  return { recent, before, today: series[series.length - 1] || 0, ratio: before ? recent / before : null };
}

/** Texto de la columna «Última semana». */
export function trendLabel({ recent, today, ratio }) {
  if (ratio === null) return { text: recent || today ? 'nuevo' : 'sin cambio', strong: false };
  if (ratio >= 2) return { text: '×' + ratio.toLocaleString('es-ES', { maximumFractionDigits: ratio < 10 ? 1 : 0 }), strong: true };
  return { text: fmtSigned(Math.round((ratio - 1) * 100)), strong: false };
}

// ---------------------------------------------------------------------------
// Grafica
// ---------------------------------------------------------------------------

const sum = (rows, key) => rows.reduce((s, r) => s + r[key], 0);

/** Agrupa de 7 en 7 dias, acabando hoy; la semana de hoy sigue en curso. */
export function weekly(points) {
  const out = [];
  for (let end = points.length; end > 0; end -= 7) {
    const chunk = points.slice(Math.max(0, end - 7), end);
    if (chunk.length < 7 && out.length) break; // los dias sueltos del principio no son una semana
    const mark = chunk.find((p) => p.tick); // el mes se escribe en la semana en que empieza
    const week = { value: chunk.reduce((s, p) => s + p.value, 0), axis: (mark || chunk[0]).axis, label: 'semana del ' + chunk[0].short, tick: !!mark };
    if (chunk[chunk.length - 1].partial) week.partial = true;
    out.unshift(week);
  }
  return out;
}

/**
 * Puntos de la grafica grande: medias horas (24 h), tramos de 6 h (7 dias) o
 * dias. El ultimo es el que esta en curso (`partial`): va a rayas y sin numero.
 * `max` = cuantos caben; si no caben, los dias se juntan por semanas.
 */
export function pointsFor(model, days, metric, max = Infinity) {
  if (days === 1) {
    return model.halves.slice(-48).map((h, i, a) => {
      const time = clock(h.ts);
      const p = { value: h[metric], axis: time, label: 'a las ' + time, tick: time.endsWith(':00') && Number(time.slice(0, 2)) % 4 === 0 };
      if (i === a.length - 1) p.partial = true;
      return p;
    });
  }
  if (days === 7) {
    const slots = new Map();
    // La semana no empieza en punto: el primer tramo, si llega cortado, pareceria una caida.
    const whole = model.halves.findIndex((h) => Number(clock(h.ts).slice(0, 2)) % 6 === 0 && clock(h.ts).endsWith(':00'));
    for (const h of model.halves.slice(whole)) {
      const from = Math.floor(Number(clock(h.ts).slice(0, 2)) / 6) * 6, day = madridDay(h.ts), key = day + ' ' + from;
      if (!slots.has(key)) slots.set(key, { value: 0, axis: dayShort(day), label: dayLong(day) + ', de ' + from + ' a ' + (from + 6) + ' h', tick: from === 0 });
      slots.get(key).value += h[metric];
    }
    const out = Array.from(slots.values());
    out[out.length - 1].partial = true;
    return out;
  }
  const rows = model.days.slice(-days);
  const every = days === 30 ? 5 : days === 90 ? 15 : 0;
  const points = rows.map((r, i) => {
    const p = {
      value: r[metric], axis: every ? dayShort(r.day) : MONTHS[Number(r.day.slice(5, 7)) - 1], label: dayLong(r.day), short: dayShort(r.day),
      tick: every ? (rows.length - 1 - i) % every === 0 : r.day.endsWith('-01'),
    };
    if (i === rows.length - 1) p.partial = true;
    return p;
  });
  return points.length > max ? weekly(points) : points;
}

/** Puntos de la ficha: los 30 dias de una herramienta o un cliente. */
export function detailPoints(model, kind, id, metric) {
  const days = model.days.slice(-DETAIL_DAYS);
  return dailyOf(model, kind, id, metric).map((value, i) => {
    const p = { value, axis: dayShort(days[i].day), label: dayLong(days[i].day), short: dayShort(days[i].day), tick: (DETAIL_DAYS - 1 - i) % 7 === 0 };
    if (i === DETAIL_DAYS - 1) p.partial = true;
    return p;
  });
}

/** Tope redondo del eje. Su mitad tambien se escribe: con llamadas tiene que ser un entero. */
export function niceTop(max, integer) {
  if (!max || max <= 0) return integer ? 4 : 0.02;
  const e = Math.pow(10, Math.floor(Math.log10(max)));
  const steps = integer && e <= 1 ? [2, 4, 6, 8, 10] : [1, 2, 3, 4, 6, 8, 10];
  return steps.find((s) => max <= s * e * (1 + 1e-9)) * e;
}

/**
 * Cifra grande del periodo y su base de comparacion. La cifra suma hoy; el
 * cambio compara dias enteros, sin hoy, para que no se hunda cada manana.
 */
export function periodTotal(model, days, metric) {
  if (days === 1) {
    return { value: model.windows[1][metric], current: sum(model.halves.slice(-48), metric), previous: sum(model.halves.slice(-96, -48), metric), base: 'las 24 h anteriores' };
  }
  const rows = model.days;
  const value = days <= DETAIL_DAYS ? model.windows[days][metric] : sum(rows.slice(-days), metric);
  if (rows.length < 2 * days + 1) return { value, since: 'desde el ' + dayShort(rows[0].day) };
  return { value, current: sum(rows.slice(-days - 1, -1), metric), previous: sum(rows.slice(-2 * days - 1, -days - 1), metric), base: 'los ' + days + ' días anteriores' };
}

/** «+12 % frente a los 30 días anteriores», partido en lo que va en negrita y el resto. */
export function changeLabel(total, metric) {
  if (total.previous === undefined) return { strong: '', text: total.since };
  if (!total.previous) return { strong: '', text: total.current ? 'nada en ' + total.base : 'tampoco hubo antes' };
  const pct = Math.round(((total.current - total.previous) / total.previous) * 100);
  if (pct > 300) {
    const times = (total.current / total.previous).toLocaleString('es-ES', { maximumFractionDigits: 1 });
    return { strong: times + ' veces', text: (metric === 'calls' ? 'las' : 'los') + ' de ' + total.base };
  }
  if (pct === 0) return { strong: '', text: 'igual que ' + total.base };
  return { strong: fmtSigned(pct), text: 'frente a ' + total.base };
}

// ---------------------------------------------------------------------------
// Salud
// ---------------------------------------------------------------------------

const SILENCE_MS = 3 * 60 * 60 * 1000;

/** Lo que falla ahora (problems) y lo que se sabe y no avisa (notes). Mismo criterio que el cron de salud. */
export function healthSummary(h, now = Date.now()) {
  const problems = [];
  const notes = [];
  if (!h) return { ok: false, problems, notes, cronOk: '', lastEvent: null };
  for (const b of h.broken_tools || []) {
    const count = b.errors + ' de ' + b.total + ' llamadas en 6 horas';
    if (b.paged === false) {
      // Los errores son del llamante o del destino y la descarga de prueba funciona: el cron no avisa.
      notes.push(b.tool + ': fallan ' + count + ' por las direcciones pedidas, no por nosotros.');
      continue;
    }
    const agents = b.agents && b.agents.length ? ', de ' + listEs(b.agents.length > 4 ? [...b.agents.slice(0, 3), (b.agents.length - 3) + ' más'] : b.agents) : '';
    const canary = h.canary && !h.canary.ok ? ' La descarga de prueba también falla: ' + h.canary.detail + '.' : '';
    problems.push({ kind: 'tool', tool: b.tool, title: b.tool + ' falla para todos', detail: 'Fallan ' + count + agents + '.' + (b.topDetail ? ' ' + b.topDetail + '.' : '') + canary });
  }
  if (h.last_event_ts === null || h.last_event_ts === undefined) problems.push({ kind: 'silence', title: 'Aún no hay ningún evento', detail: '' });
  else if (now - h.last_event_ts > SILENCE_MS) problems.push({ kind: 'silence', title: 'Sin señal desde ' + when(h.last_event_ts, now), detail: 'No llega ningún evento, ni siquiera una conexión.' });
  for (const c of h.crons || []) {
    if (!c.last_error) continue;
    if (c.last_ok_ts !== null && c.last_error_ts !== null && c.last_error_ts < c.last_ok_ts) continue; // ya se recupero
    const at = c.last_error_ts ? ' (' + when(c.last_error_ts, now) + ')' : '';
    if (c.muted) notes.push('Tarea ' + c.name + ', fallo conocido: ' + c.last_error + at + '.');
    else problems.push({ kind: 'cron', title: 'La tarea ' + c.name + ' falla', detail: c.last_error + at + '.' });
  }
  const cronOk = (h.crons || []).map((c) => c.name + ': ' + (c.last_ok_ts ? when(c.last_ok_ts, now) : 'sin marca')).join(' | ');
  return { ok: problems.length === 0, problems, notes, cronOk, lastEvent: h.last_event_ts ?? null };
}

// ---------------------------------------------------------------------------
// Estado guardado y respuesta del servidor
// ---------------------------------------------------------------------------

/** localStorage -> estado valido: ignora lo que no reconoce, incluido lo que guardaba el panel anterior. */
export function sanitizeState(saved, defaults) {
  const s = { ...defaults };
  if (!saved || typeof saved !== 'object') return s;
  if (PERIODS.includes(saved.days)) s.days = saved.days;
  if (saved.chart === 'line' || saved.chart === 'bar') s.chart = saved.chart;
  if (saved.metric === 'calls' || saved.metric === 'revenue') s.metric = saved.metric;
  if (saved.internal === true) s.internal = true;
  return s;
}

/**
 * Respuesta de /analytics/data (fase 25.20). Con la sesion de Access caducada,
 * el edge contesta un 302 hacia otro origen: con redirect:'manual' llega como
 * `opaqueredirect` (status 0); con follow seria un TypeError "Failed to fetch"
 * que no distingue "sin sesion" de "sin red".
 */
export function classifyDataResponse(res, body) {
  const type = res && res.type;
  const status = Number((res && res.status) || 0);
  const ct = String((res && res.contentType) || '');
  const expired = { kind: 'expired', message: 'La sesión de Cloudflare Access ha caducado.' };
  if (type === 'opaqueredirect' || status === 0 || status === 401 || status === 403) return expired;
  if (status === 503) {
    const quota = body && body.reason === 'database quota';
    const until = quota && body.retry_after_utc ? ' Vuelve a las ' + clock(Date.parse(body.retry_after_utc)) + '.' : '';
    return { kind: 'unavailable', message: quota ? 'Se ha agotado la lectura diaria de la base de datos.' + until : 'La base de datos no está disponible. Prueba en unos minutos.' };
  }
  if (status === 502) return { kind: 'http', message: 'La base de datos no ha contestado. Prueba en un minuto.' };
  if (!(res && res.ok)) return { kind: 'http', message: 'El servidor ha contestado con un error ' + status + '.' };
  if (!/json/i.test(ct)) return expired;
  if (!body || typeof body !== 'object') return { kind: 'http', message: 'El servidor ha contestado sin datos.' };
  return { kind: 'ok', message: '' };
}
