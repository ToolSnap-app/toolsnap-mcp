// App del panel /analytics (DOM), diseno «Mesa, una grafica». Las funciones
// puras viven en panel-lib.js; panel.ts concatena ambos ficheros en un script
// inline (type module) y retira esta linea de import al ensamblar
// (test/analytics-panel.ts lo comprueba).
import {
  SECTIONS, DETAIL_DAYS, fmt, fmtUsd, fmtMs, fmtPct, plural, esc, clock, madridDay, when, shortId, listEs, periodLabel, detailDays,
  buildModel, coverageNotice, dailyOf, weekTrend, trendLabel, pointsFor, detailPoints, niceTop, periodTotal, changeLabel, sanitizeState, classifyDataResponse,
} from './panel-lib.js';

// ---------------------------------------------------------------------------
// Estado
// ---------------------------------------------------------------------------
const LS_KEY = 'ts_panel';
// Fase 25.20 — marca de una recarga pedida por el boton de cargar con la sesion
// de Access caducada: al volver, la primera carga salta la cache del servidor.
const RELOAD_FRESH_KEY = 'ts_panel_reload_fresh';
// true mientras esta carga venga de esa recarga: si Access sigue sin sesion, no
// se recarga otra vez (evita un bucle si el login de Access no se completa).
let reloadedForSession = false;
const STALE_MS = 15 * 60 * 1000;
const PAGE = 50;
const DEFAULTS = { days: 30, chart: 'bar', metric: 'calls', internal: false };
let state = DEFAULTS;
try { state = sanitizeState(JSON.parse(localStorage.getItem(LS_KEY) || '{}'), DEFAULTS); } catch (e) { state = { ...DEFAULTS }; }

let model = null; // buildModel del ultimo payload; null = aun no hay datos
let shownInternal = state.internal; // el trafico que ensenan los datos de `model`
let lastLoad = Date.now();
let loadSeq = 0;
let view = 'tools';
let selected = null;
let query = '';
let limit = PAGE;
let sort = { key: 'calls', dir: -1 };

function saveState() {
  try { localStorage.setItem(LS_KEY, JSON.stringify(state)); } catch (e) { /* private mode */ }
}

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));
const icon = (name) => '<svg class="ico" aria-hidden="true"><use href="#i-' + name + '"/></svg>';
const panelEl = (name) => $('[data-panel="' + name + '"]');
/** Lo que suman los clientes, sin escaneres: la base de todos los repartos. Con lo interno, el total del periodo si los cuenta. */
const fromClients = (metric) => win().clients.reduce((s, c) => s + c[metric], 0);
const isPick = () => view === 'tools' || view === 'clients';
const win = () => model.windows[detailDays(state.days)];
const inPeriod = () => 'en ' + periodLabel(detailDays(state.days));
const money = () => state.metric === 'revenue';
const fmtMetric = (v) => (money() ? fmtUsd(v) : fmt(v));

/** Anchos desde data-w y repartos desde data-grow: el markup no lleva estilos inline, los aplica el DOM. */
function applySizes(root) {
  $$('[data-w]', root).forEach((el) => { el.style.width = el.dataset.w; });
  $$('[data-grow]', root).forEach((el) => { el.style.flexGrow = el.dataset.grow; });
}
function setPanel(name, html) {
  const el = panelEl(name);
  el.innerHTML = html;
  el.hidden = html === '';
  applySizes(el);
}
/** Cada parte se pinta por separado: un fallo en una no tumba las demas. */
function safely(name, fn) {
  try { fn(); } catch (e) { setPanel(name, '<p class="state">Esta parte no se ha podido pintar: ' + esc(e && e.message ? e.message : String(e)) + '</p>'); }
}

/** Aviso de arriba. `signIn` anade el boton que vuelve a entrar por Access. */
function showNotice(level, text, signIn) {
  const notice = $('#notice');
  notice.className = 'notice' + (level === 'info' ? ' info' : '');
  notice.innerHTML = icon(level === 'info' ? 'arrows-clockwise' : 'warning-circle') + '<p>' + esc(text) + '</p>'
    + (signIn ? '<button type="button" data-signin="1">Volver a entrar</button>' : '');
  notice.hidden = false;
}
/** Sin datos previos no hay nada que ensenar: el motivo va en el aviso de arriba. */
function markNotLoaded() {
  ['alerts', 'health', 'overview', 'money', 'table', 'detail'].forEach((name) => setPanel(name, ''));
}
/** Recarga la pagina: la navegacion pasa por el login de Access y vuelve aqui. */
function signInAgain(fresh) {
  if (fresh) { try { sessionStorage.setItem(RELOAD_FRESH_KEY, '1'); } catch (e) { /* private mode */ } }
  location.reload();
}

// ---------------------------------------------------------------------------
// Grafica (SVG propio, ancho medido para que el texto no escale)
// ---------------------------------------------------------------------------
const cadence = (points) => (state.days === 1 ? 'cada media hora' : state.days === 7 ? 'cada 6 horas' : points === 'week' ? 'por semana' : 'al día');

function drawChart(box, series, opts) {
  const n = series.length;
  if (series.every((p) => p.value === 0)) {
    box.innerHTML = '<p class="state">' + (money() ? 'Sin ingresos' : 'Sin llamadas') + ' en este periodo.</p>';
    return;
  }
  const W = box.clientWidth, H = opts.height, ML = opts.left, MB = 24, MT = 22, plotH = H - MB - MT;
  // El ultimo punto esta en curso (a rayas, sin numero). El numero escrito es
  // el del ultimo tramo completo: el dato real y no una suposicion.
  const hasPartial = !!series[n - 1].partial;
  const lastIdx = hasPartial ? n - 2 : n - 1;
  const top = niceTop(Math.max(...series.map((p) => p.value)), !money());
  const step = (W - ML) / n, bar = Math.max(1, step - (step > 8 ? 3 : 1));
  const xAt = (i) => ML + i * step, mid = (i) => xAt(i) + bar / 2;
  const yAt = (v) => H - MB - (v / top) * plotH;
  const r1 = (v) => Math.round(v * 10) / 10;
  const axisValue = (v) => (money() ? v.toLocaleString('es-ES', { maximumFractionDigits: 4 }) : fmt(v));

  let svg = [0, 0.5, 1].map((g) => '<line class="grid" x1="' + ML + '" x2="' + W + '" y1="' + r1(yAt(top * g)) + '" y2="' + r1(yAt(top * g)) + '"/>'
    + '<text x="' + (ML - 10) + '" y="' + r1(yAt(top * g) + 4) + '" text-anchor="end">' + axisValue(top * g) + '</text>').join('');

  if (state.chart === 'bar') {
    svg += series.map((p, i) => {
      const h = p.value ? Math.max(2, (p.value / top) * plotH) : 0;
      return '<rect class="bar-mark' + (p.partial ? ' partial' : '') + (bar <= 4 ? ' thin' : '') + '" x="' + r1(xAt(i)) + '" y="' + r1(H - MB - h) + '" width="' + r1(bar) + '" height="' + r1(h) + '" rx="' + (bar > 6 ? 2 : 0) + '"/>';
    }).join('');
  } else {
    const path = (from, to) => series.slice(from, to).map((p, i) => (i ? 'L' : 'M') + r1(mid(from + i)) + ' ' + r1(yAt(p.value))).join('');
    svg += '<path class="line" d="' + path(0, lastIdx + 1) + '"/>';
    if (hasPartial) {
      svg += '<path class="line-partial" d="' + path(n - 2, n) + '"/>'
        + '<circle class="partial-dot" cx="' + r1(mid(n - 1)) + '" cy="' + r1(yAt(series[n - 1].value)) + '" r="3.5"/>';
    }
  }

  // El numero va encima de todo lo que queda debajo de su texto; si sube mucho, una linea lo une a su punto.
  const text = fmtMetric(series[lastIdx].value), pointY = yAt(series[lastIdx].value);
  const right = state.chart === 'bar' ? xAt(lastIdx) + bar - (bar < 10 ? 4 : 0) : mid(lastIdx) - 5, width = text.length * 7.6;
  const highest = Math.min(...series.slice(0, lastIdx + 1).filter((p, i) => xAt(i) + bar > right - width).map((p) => yAt(p.value)));
  const labelY = Math.max(12, highest - 9);
  svg += '<g class="last">'
    + (state.chart === 'line' ? '<circle class="end-dot" cx="' + r1(mid(lastIdx)) + '" cy="' + r1(pointY) + '" r="4"/>' : '')
    + (pointY - labelY > 16 ? '<line class="lead" x1="' + r1(mid(lastIdx)) + '" x2="' + r1(mid(lastIdx)) + '" y1="' + r1(labelY + 4) + '" y2="' + r1(pointY - 5) + '"/>' : '')
    + '<text class="end-label" x="' + r1(right) + '" y="' + r1(labelY) + '" text-anchor="end">' + text + '</text></g>';

  const slots = opts.slots; // 7 dias: la fecha se escribe al empezar cada dia, no bajo cada tramo
  let previous = Infinity;
  for (let i = n - 1; i >= 0; i--) {
    const now = i === n - 1 && !slots;
    const x = slots ? Math.min(xAt(i), W - 42) : Math.min(mid(i), W - (opts.nowText === 'ahora' ? 20 : 12));
    if ((!series[i].tick && !now) || previous - x < 54) continue;
    previous = x;
    svg += '<text x="' + r1(x) + '" y="' + (H - 5) + '" text-anchor="' + (slots || i === 0 ? 'start' : 'middle') + '">' + (now ? opts.nowText : series[i].axis) + '</text>';
  }
  svg += '<line class="guide" y1="' + (MT - 6) + '" y2="' + (H - MB) + '" visibility="hidden"/>';

  box.innerHTML = '<div class="chart-hit" tabindex="0" role="img" aria-label="' + esc(opts.label + '. Último dato completo, ' + series[lastIdx].label + ': ' + text + '. Flechas para recorrer.') + '">'
    + '<svg viewBox="0 0 ' + W + ' ' + H + '" height="' + H + '" aria-hidden="true">' + svg + '</svg></div><div class="tip" aria-live="polite" hidden></div>';
  const hit = $('.chart-hit', box), tip = $('.tip', box), guide = $('.guide', box), bars = $$('.bar-mark', box);
  let at = n - 1;
  const show = (i) => {
    at = Math.max(0, Math.min(n - 1, i));
    const p = series[at];
    box.classList.add('reading');
    bars.forEach((b, j) => b.classList.toggle('lit', j === at));
    if (state.chart === 'line') { guide.setAttribute('x1', mid(at)); guide.setAttribute('x2', mid(at)); guide.setAttribute('visibility', 'visible'); }
    tip.innerHTML = '<b>' + fmtMetric(p.value) + '</b> ' + esc(p.label) + (p.partial ? ', hasta las ' + clock(model.now) : '');
    tip.hidden = false;
    const half = tip.offsetWidth / 2;
    tip.style.left = Math.max(half, Math.min(W - half, mid(at))) + 'px';
    tip.style.top = Math.max(26, yAt(p.value) - 8) + 'px';
  };
  const hide = () => { box.classList.remove('reading'); guide.setAttribute('visibility', 'hidden'); tip.hidden = true; };
  const follow = (ev) => show(Math.floor((ev.clientX - hit.getBoundingClientRect().left - ML) / step));
  hit.addEventListener('pointermove', follow);
  hit.addEventListener('pointerdown', follow);
  hit.addEventListener('pointerleave', (ev) => { if (ev.pointerType !== 'touch') hide(); }); // con el dedo, el dato se queda hasta tocar fuera
  hit.addEventListener('focus', () => { if (hit.matches(':focus-visible')) show(at); });
  hit.addEventListener('blur', hide);
  hit.addEventListener('keydown', (ev) => {
    const to = { ArrowLeft: at - 1, ArrowRight: at + 1, Home: 0, End: n - 1 }[ev.key];
    if (to === undefined) return;
    ev.preventDefault();
    show(to);
  });
}

function drawCharts() {
  const big = $('#chart');
  if (big) {
    const series = pointsFor(model, state.days, state.metric, Math.floor((big.clientWidth - 48) / 2.2));
    const unit = cadence(series[0].label.startsWith('semana') ? 'week' : 'day');
    $('#chart-unit').textContent = (money() ? 'Ingresos en dólares ' : 'Llamadas ') + unit;
    drawChart(big, series, {
      height: innerWidth < 760 ? 190 : 240, left: 48, slots: state.days === 7, nowText: state.days === 1 ? 'ahora' : 'hoy',
      label: (money() ? 'Ingresos ' : 'Llamadas ') + unit + ', ' + periodLabel(state.days),
    });
  }
  const small = $('#detail-chart');
  if (small) {
    drawChart(small, detailPoints(model, view, selected, state.metric), {
      height: 150, left: 44, slots: false, nowText: 'hoy', label: (money() ? 'Ingresos' : 'Llamadas') + ' al día de ' + selected + ', 30 días',
    });
  }
}

// ---------------------------------------------------------------------------
// Perspectiva global
// ---------------------------------------------------------------------------
const GROUPS = { script: 'python-script', assistant: 'Claude, Gemini, ChatGPT y otros asistentes', other: 'Otros programas', own: 'toolsnap-… (puede ser uso nuestro)' };

function strip(rows) {
  return '<div class="strip" aria-hidden="true">' + rows.map((r) => '<i class="c-' + r.tone + '" data-grow="' + r.value + '"></i>').join('') + '</div>'
    + '<ul class="keys">' + rows.map((r) => '<li' + (r.title ? ' title="' + esc(r.title) + '"' : '') + '><span class="key c-' + r.tone + '"></span>' + esc(r.label) + ' <b>' + r.text + '</b></li>').join('') + '</ul>';
}

function whoCalls() {
  const clients = win().clients, total = fromClients('calls');
  if (!total) return '';
  const rows = Object.keys(GROUPS).map((g) => ({ tone: g, label: GROUPS[g], value: clients.filter((c) => c.group === g).reduce((s, c) => s + c.calls, 0) })).filter((r) => r.value);
  rows.forEach((r) => { r.text = fmt(r.value); });
  const script = rows.find((r) => r.tone === 'script');
  return '<section class="split"><h2>Quién llama, ' + inPeriod() + '</h2>'
    + (script ? '<p><b>El ' + fmtPct(script.value, total) + ' llega con el nombre python-script.</b> Es genérico: puede ser un programa o varios. Sin él quedan ' + plural(total - script.value, 'llamada', 'llamadas') + '.</p>' : '')
    + strip(rows) + '</section>';
}

function whoPays() {
  const paying = win().clients.filter((c) => c.revenue > 0).sort((a, b) => b.revenue - a.revenue);
  if (!paying.length) return '';
  const total = paying.reduce((s, c) => s + c.revenue, 0), own = paying.filter((c) => c.group === 'own');
  const rows = paying.slice(0, 7).map((c) => ({ tone: c.group, label: clientName(c.id), value: c.revenue * 1000, text: fmtUsd(c.revenue) }));
  const rest = paying.slice(7).reduce((s, c) => s + c.revenue, 0);
  if (rest) rows.push({ tone: 'other', label: 'Otros ' + (paying.length - 7), value: rest * 1000, text: fmtUsd(rest) });
  return '<section class="split"><h2>Quién paga, ' + inPeriod() + '</h2>'
    + (own.length ? '<p><b>El ' + fmtPct(own.reduce((s, c) => s + c.revenue, 0), total) + ' entra por ' + esc(listEs(own.map((c) => c.id))) + '.</b> Puede ser uso nuestro.</p>' : '')
    + strip(rows) + '</section>';
}

function renderOverview() {
  if (!isPick()) { setPanel('overview', ''); return; }
  const figure = (metric, label, format) => {
    const total = periodTotal(model, state.days, metric), change = changeLabel(total, metric);
    return '<button type="button" class="fig" data-metric="' + metric + '" aria-pressed="' + (state.metric === metric) + '"><b>' + format(total.value) + '</b><span>' + label + '</span>'
      + '<span' + (state.days > 1 && total.base ? ' title="Compara días enteros, sin contar hoy"' : '') + '>' + (change.strong ? '<i>' + change.strong + '</i> ' : '') + esc(change.text) + '</span></button>';
  };
  const chartButton = (kind, name, text) => '<button type="button" data-chart="' + kind + '" aria-pressed="' + (state.chart === kind) + '">' + icon(name) + text + '</button>';
  setPanel('overview', '<div class="figures">' + figure('calls', 'llamadas', fmt) + figure('revenue', 'de ingresos', fmtUsd)
    + '<div class="fig"><b>' + fmt(win().agents) + '</b><span>agentes distintos</span><span>' + inPeriod() + '</span></div></div>'
    + '<div class="chart-head"><p class="chart-title"><b id="chart-unit"></b> <span>de todas las herramientas</span></p>'
    + '<div class="seg" role="group" aria-label="Tipo de gráfica">' + chartButton('line', 'line', 'Línea') + chartButton('bar', 'bars', 'Barras') + '</div></div>'
    + '<figure class="chart" id="chart"></figure>'
    + (view === 'tools' ? (money() ? whoPays() : whoCalls()) : ''));
}

const OUTCOMES = { free: 'Gratis', paid: 'Pagadas', unpaid: 'Vieron el precio y no pagaron', failed: 'Con fallo', credit: 'Recargas de saldo', other: 'Otras' };

function renderMoney() {
  if (view !== 'purchases') { setPanel('money', ''); return; }
  const w = win(), c = model.credits, wall = w.paywall;
  const figure = (value, label, sub) => '<div class="fig"><b>' + value + '</b><span>' + label + '</span><span>' + sub + '</span></div>';
  const bought = c ? c.purchased_30d : null;
  setPanel('money', '<div class="figures">'
    + (c ? figure(fmtUsd(c.outstanding_usdc), 'sin gastar', 'en ' + plural(c.accounts, 'cuenta', 'cuentas'))
      + figure(fmtUsd(bought.crypto.total_usdc + bought.fiat.total_usdc), 'comprado en 30 días', bought.crypto.count + ' con cripto, ' + bought.fiat.count + ' con tarjeta') : '')
    + figure(fmtUsd(w.revenue - w.cost), 'de margen ' + inPeriod(), fmtUsd(w.revenue) + ' de ingresos, ' + fmtUsd(w.cost) + ' de coste estimado')
    + figure(wall.hit_payers ? wall.converted_payers + ' de ' + wall.hit_payers : '0', wall.hit_payers ? 'agentes pagaron tras ver el precio' : 'agentes vieron el precio', inPeriod())
    + '</div>'
    + (state.days > DETAIL_DAYS ? '<p class="note">El detalle llega hasta 30 días.</p>' : '')
    + (c ? '<p class="note">Desde el principio, contando nuestras cuentas: ' + fmtUsd(c.lifetime_purchased_usdc) + ' comprados y ' + fmtUsd(c.lifetime_consumed_usdc) + ' gastados.</p>' : '')
    + (w.outcomes.length ? '<section class="split"><h2>Cómo acaban las llamadas, ' + inPeriod() + '</h2>'
      + strip(w.outcomes.map((o) => ({ tone: o.id, label: OUTCOMES[o.id], value: o.calls, text: fmt(o.calls), title: o.types.join(', ') }))) + '</section>' : ''));
}

// ---------------------------------------------------------------------------
// Tabla
// ---------------------------------------------------------------------------
const KINDS = {
  internal: ['Nuestro', 'ours'], muted: ['Nuestro, sin aviso', 'muted'], upstream: ['La web de destino', 'site'], caller: ['El agente', 'agent'],
  payment: ['El pago', 'agent'], money: ['El dinero', 'ours'],
};
const GROUP_NAME = { script: 'Programa', assistant: 'Asistente', other: 'Programa', own: 'Puede ser nuestro' };
const VIEWS = {
  tools: { title: 'Herramientas', search: 'Buscar herramienta', sort: ['calls', -1] },
  clients: { title: 'Clientes', search: 'Buscar cliente', sort: ['calls', -1] },
  failures: { title: 'Fallos', search: 'Buscar en los fallos', sort: ['ts', -1], empty: 'Ningún fallo en 30 días.' },
  purchases: { title: 'Compras', search: 'Buscar cuenta', sort: ['ts', -1], empty: 'Aún no hay compras de saldo.' },
  directories: { title: 'Directorios', search: 'Buscar directorio', sort: ['connects', -1], empty: 'Ningún directorio se ha conectado en 7 días.' },
};
const clientName = (id) => (id === 'unknown' ? 'Sin nombre' : id);
const cut = (text, max) => (text.length > max ? text.slice(0, max - 1).trimEnd() + '…' : text);
const failed = (t) => t.ours + t.site + t.agent;
const keyTag = (tone, text) => '<span class="tag"><span class="key c-' + tone + '"></span>' + text + '</span>';

/** Fallos nuestros de una herramienta: texto, tono e icono. */
function ownFaults(t) {
  if (model.broken.has(t.id)) return { text: 'Rota', tone: 'down', icon: 'warning-circle' };
  if (t.ours / t.calls >= 0.01) return { text: fmt(t.ours), tone: 'look', icon: 'warning' };
  return { text: t.ours ? fmt(t.ours) : 'Ninguno', tone: t.ours ? '' : 'good', icon: '' };
}
function mini(series) {
  const max = Math.max(...series);
  return '<svg class="mini" width="90" height="22" viewBox="0 0 90 22" aria-hidden="true">' + series.map((v, i) => {
    if (!v) return '';
    const h = Math.max(1, (v / max) * 22);
    return '<rect' + (i === series.length - 1 ? ' class="now"' : '') + ' x="' + i * 3 + '" y="' + (22 - h).toFixed(1) + '" width="2" height="' + h.toFixed(1) + '"/>';
  }).join('') + '</svg>';
}
function failRate(t) {
  const n = failed(t);
  const part = (tone, v) => (v ? '<s class="c-' + tone + '" data-w="' + Math.max(1, Math.min(56, (v / t.calls / 0.4) * 56)).toFixed(1) + 'px"></s>' : '');
  return '<span class="rate" title="' + esc(t.ours + ' nuestros, ' + t.site + ' de la web de destino, ' + t.agent + ' del agente') + '"><i>' + part('ours', t.ours) + part('site', t.site) + part('agent', t.agent) + '</i>'
    + '<span' + (n ? '' : ' class="soft"') + '>' + (n ? fmtPct(n, t.calls) : '0') + '</span></span>';
}
function trendCell(row) {
  const t = trendLabel(row.trend);
  return t.strong ? t.text : '<span class="soft">' + t.text + '</span>';
}

// Columna: [clave, titulo, celda, clases, valor para ordenar (null = no se ordena), ayuda]. `lo`, `mid` y `xs` se van, por ese orden, segun se estrecha.
function columns() {
  const daily = ['daily', '30 días', (r) => mini(r.daily), 'lo', null];
  const trend = ['trend', 'Última semana', trendCell, 'num mid', (r) => (r.trend.ratio === null ? (r.trend.recent || r.trend.today ? 1e9 : 1) : r.trend.ratio), 'Media diaria de los últimos 7 días completos frente a los 22 anteriores'];
  const calls = ['calls', 'Llamadas', (r) => '<b>' + fmt(r.calls) + '</b>', 'num'];
  const revenue = ['revenue', 'Ingresos', (r) => (r.revenue ? '<b>' + fmtUsd(r.revenue) + '</b>' : '<span class="soft">0</span>'), 'num'];
  if (view === 'tools') {
    return [
      ['id', 'Herramienta', (r) => '<code class="name" title="' + esc(r.id) + '">' + esc(r.id) + '</code>'],
      ['ours', 'Fallos nuestros', (r) => { const f = ownFaults(r); return '<span class="tag ' + f.tone + '">' + (f.icon ? icon(f.icon) : '') + f.text + '</span>'; }, 'mid', (r) => (model.broken.has(r.id) ? 1e9 : r.ours), 'En ámbar desde el 1 % de las llamadas'],
      daily, calls, ...(money() ? [revenue] : []), trend,
      ['fail', 'Fallan', failRate, money() ? 'num xs' : 'num', (r) => failed(r) / r.calls],
      ...(money() ? [] : [['p50', 'Respuesta', (r) => (r.p50 === null ? '<span class="soft">sin dato</span>' : '<span title="La mitad en ' + fmtMs(r.p50) + ', casi todas en ' + fmtMs(r.p95) + '">' + fmtMs(r.p50) + '</span>'), 'num lo', (r) => r.p50 ?? -1]]),
    ];
  }
  if (view === 'clients') {
    const total = fromClients(state.metric);
    return [
      ['id', 'Cliente', (r) => '<b class="name" title="' + esc(r.id) + '">' + esc(clientName(r.id)) + '</b>'],
      ['group', 'Qué es', (r) => keyTag(r.group, GROUP_NAME[r.group]), 'mid'],
      daily, calls, ...(money() ? [revenue] : []),
      ['share', 'Parte', (r) => '<span class="soft">' + fmtPct(r[state.metric], total) + '</span>', money() ? 'num xs' : 'num', (r) => r[state.metric]],
      trend,
    ];
  }
  if (view === 'failures') {
    return [
      ['ts', 'Cuándo', (r) => '<span class="soft">' + when(r.ts, model.now) + '</span>'],
      ['tool', 'Herramienta', (r) => '<code>' + esc(r.tool) + '</code><span class="under">' + esc(cut(r.detail, 90)) + '</span>', 'wrap'],
      ['kind', 'De quién es', (r) => keyTag((KINDS[r.kind] || KINDS.caller)[1], (KINDS[r.kind] || [r.kind])[0]), 'fold'],
      ['detail', 'Qué dijo', (r) => '<span title="' + esc(r.type + ': ' + r.detail) + '">' + esc(cut(r.detail, 160)) + '</span>', 'mid wrap'],
      ['client', 'Cliente', (r) => '<span class="name" title="' + esc(r.clientLabel) + '">' + esc(r.clientLabel) + '</span>', 'mid'],
      ['payer', 'Quién', (r) => '<code title="' + esc(r.payer) + '">' + esc(shortId(r.payer)) + '</code>', 'lo'],
    ];
  }
  if (view === 'purchases') {
    return [
      ['ts', 'Cuándo', (r) => when(r.ts, model.now)],
      ['via', 'Con qué', (r) => r.via],
      ['payer', 'Cuenta', (r) => '<code title="' + esc(r.payer) + '">' + esc(shortId(r.payer)) + '</code>', 'mid'],
      ['note', 'Nota', (r) => '<span class="name soft" title="' + esc(r.note) + '">' + esc(r.note) + '</span>', 'lo'],
      ['amount', 'Importe', (r) => (r.replay || !r.amount ? '<span class="soft">repetida, no suma</span>' : '<b>' + fmtUsd(r.amount) + '</b>'), 'num'],
    ];
  }
  return [
    ['id', 'Directorio', (r) => '<b class="name" title="' + esc(r.id) + '">' + esc(clientName(r.id)) + '</b>'],
    ['connects', 'Conexiones en 7 días', (r) => fmt(r.connects), 'num'],
    ['seen', 'Última visita', (r) => when(r.seen, model.now), 'num mid'],
  ];
}

const baseRows = () => (isPick() ? win()[view] : model[view]);
const withDaily = (r) => { const daily = dailyOf(model, view, r.id, state.metric); return { ...r, daily, trend: weekTrend(daily) }; };

function rowsNow(cols) {
  const words = query.trim().toLowerCase();
  let rows = isPick() ? baseRows().map(withDaily) : baseRows();
  // «Ver sus fallos» trae el nombre exacto: los que solo lo mencionan en su texto no son suyos.
  const own = view === 'failures' && words ? rows.filter((r) => [r.tool, r.client].some((name) => name.toLowerCase() === words)) : [];
  if (own.length) rows = own;
  else if (words) {
    rows = rows.filter((r) => [r.id, r.id && clientName(r.id), r.tool, r.detail, r.clientLabel, r.client, r.payer, r.via, r.note, r.group && GROUP_NAME[r.group], r.kind && (KINDS[r.kind] || [''])[0]].join(' ').toLowerCase().includes(words));
  }
  const col = cols.find((c) => c[0] === sort.key), valueOf = (col && col[4]) || ((r) => r[sort.key]);
  return rows.slice().sort((a, b) => { const x = valueOf(a), y = valueOf(b); return (typeof x === 'string' ? x.localeCompare(y, 'es') : x - y) * sort.dir || 0; });
}

function footer() {
  const w = win();
  if (view === 'tools') {
    return '<p class="legend"><span><span class="key c-ours"></span>Fallo nuestro</span><span><span class="key c-site"></span>La web de destino</span><span><span class="key c-agent"></span>La petición del agente</span></p>'
      + (w.p50 ? '<p class="note">Entre todas, la mitad de las llamadas responde en ' + fmtMs(w.p50) + ' y casi todas en ' + fmtMs(w.p95) + '.</p>' : '');
  }
  if (view === 'clients') {
    const calling = new Set(model.windows[30].clients.map((c) => c.id)), idle = Array.from(model.connects).filter(([id]) => !calling.has(id)).sort((a, b) => b[1] - a[1]).map(([id]) => clientName(id));
    return (w.scanners ? '<p class="note">' + (shownInternal ? 'El total suma también ' : 'Fuera quedan ') + plural(w.scanners, 'llamada', 'llamadas') + ' de directorios y escáneres conocidos.</p>' : '')
      + (model.returning ? '<p class="note">' + plural(model.returning, 'agente de la semana pasada ha vuelto', 'agentes de la semana pasada han vuelto') + ' en los últimos 7 días.</p>' : '')
      + (idle.length ? '<p class="note">' + plural(idle.length, 'cliente se conectó', 'clientes se conectaron') + ' en 7 días sin llamar a nada: ' + esc(listEs(idle.length > 7 ? [...idle.slice(0, 6), (idle.length - 6) + ' más'] : idle)) + '.</p>' : '');
  }
  if (view === 'failures') {
    return model.failures.length ? '<p class="note">' + (model.failures.length >= 200 ? 'Los 200 fallos más recientes, desde ' : 'Todos los fallos desde ') + when(model.failures[model.failures.length - 1].ts, model.now) + '. Los nuestros avisan por Telegram; los demás, no.</p>' : '';
  }
  if (view === 'directories') {
    return '<p class="note">Conexiones automáticas que comprueban que seguimos vivos. No son demanda.</p>'
      + model.listings.map((l) => '<p class="note">Ficha en ' + esc(l.source) + ', comprobada ' + when(l.ts, model.now) + (l.use_count === null || l.use_count === undefined ? '' : ': ' + plural(l.use_count, 'uso', 'usos')) + '.</p>').join('');
  }
  return '';
}

/** La cabecera y el buscador se pintan al cambiar de vista; renderRows, en cada cambio, para no perder el foco del buscador. */
function renderTable() {
  if (isPick() && !baseRows().length && state.days <= DETAIL_DAYS) { setPanel('table', ''); return; } // ya lo dice la grafica
  const v = VIEWS[view];
  setPanel('table', '<div class="table-head">'
    + (isPick() ? '<h2>' + v.title + ', ' + inPeriod() + '</h2>' + (state.days > DETAIL_DAYS ? '<p>El detalle llega hasta 30 días.</p>' : '') : view === 'purchases' ? '<h2>Compras de saldo</h2>' : '')
    + '<label class="search">' + icon('magnifying-glass') + '<input id="search" type="search" autocomplete="off" placeholder="' + v.search + '" aria-label="' + v.search + '"></label></div>'
    + '<div class="table-scroll"><table' + (isPick() ? ' role="grid"' : '') + '><thead id="thead"></thead><tbody id="tbody"' + (isPick() ? ' class="pick"' : '') + '></tbody></table></div><div id="tfoot"></div>');
  $('#search').value = query;
  renderRows(false);
}

function renderRows(animate) {
  const body = $('#tbody');
  if (!body) return;
  const before = new Map(animate ? $$('tr', body).map((r) => [r.dataset.id, r.getBoundingClientRect().top]) : []);
  const cols = columns(), rows = rowsNow(cols), shown = rows.slice(0, limit);
  const tabStop = shown.some((r) => r.id === selected) ? selected : shown[0] && shown[0].id;
  $('#thead').innerHTML = '<tr>' + cols.map(([key, title, , cls = '', value, hint]) => '<th scope="col" class="' + cls + '"' + (hint ? ' title="' + esc(hint) + '"' : '')
    + (sort.key === key ? ' aria-sort="' + (sort.dir < 0 ? 'descending' : 'ascending') + '"' : '') + '>'
    + (value === null ? title : '<button type="button" data-sort="' + key + '">' + title + icon('arrow-down') + '</button>') + '</th>').join('') + '</tr>';
  body.innerHTML = shown.map((r) => '<tr' + (isPick() ? ' data-id="' + esc(r.id) + '" tabindex="' + (tabStop === r.id ? 0 : -1) + '" aria-selected="' + (selected === r.id) + '"' : '') + (r.replay ? ' class="void"' : '') + '>'
    + cols.map(([, , cell, cls = '']) => '<td class="' + cls + '">' + cell(r) + '</td>').join('') + '</tr>').join('')
    || '<tr><td colspan="' + cols.length + '"><p class="state">' + (query.trim() ? 'Nada con «' + esc(query) + '». <button type="button" data-clear="1">Quitar la búsqueda</button>' : VIEWS[view].empty || 'Sin llamadas en este periodo.') + '</p></td></tr>';
  applySizes(body);
  if (animate && !matchMedia('(prefers-reduced-motion: reduce)').matches) {
    $$('tr[data-id]', body).forEach((r) => {
      const d = before.get(r.dataset.id) - r.getBoundingClientRect().top;
      if (!d) return;
      r.style.translate = '0 ' + d + 'px';
      r.getBoundingClientRect(); // fija la salida antes de animar
      r.classList.add('moving');
      r.style.translate = '';
      r.addEventListener('transitionend', () => r.classList.remove('moving'), { once: true });
    });
  }
  const left = rows.length - shown.length;
  $('#tfoot').innerHTML = (left > 0 ? '<button type="button" class="more" data-more="1">Ver ' + Math.min(left, PAGE) + ' más</button>' : '') + footer();
}

// ---------------------------------------------------------------------------
// Ficha
// ---------------------------------------------------------------------------
const CAUSES = [
  ['ours', 'Nuestro', 'Fallo de ToolSnap o de un proveedor. Avisa por Telegram.'],
  ['site', 'La web de destino', 'La herramienta funcionó, pero la web no respondió o la bloqueó.'],
  ['agent', 'El agente', 'La petición llegó mal: falta un dato o la dirección no vale.'],
  ['muted', 'Nuestro, sin aviso', 'Venía de una prueba o de un escáner.'],
];
const facts = (rows) => '<dl class="facts">' + rows.filter(Boolean).map(([k, v]) => '<div><dt>' + k + '</dt><dd>' + v + '</dd></div>').join('') + '</dl>';
function tally(rows, keyOf) {
  const out = new Map();
  rows.forEach((r) => out.set(keyOf(r), (out.get(keyOf(r)) || 0) + 1));
  return Array.from(out).sort((a, b) => b[1] - a[1]);
}

function toolDetail(t) {
  const f = ownFaults(t), list = model.failures.filter((e) => e.tool === t.id), said = tally(list, (e) => cut(e.detail, 80)).slice(0, 4), from = tally(list, (e) => e.clientLabel).map(([name]) => name);
  return '<p class="tag ' + f.tone + '">' + (f.icon ? icon(f.icon) : '') + (f.tone === 'down' ? 'Rota ahora' : t.ours ? plural(t.ours, 'fallo nuestro', 'fallos nuestros') + ' ' + inPeriod() : 'Ningún fallo nuestro ' + inPeriod()) + '</p>'
    + detailChart()
    + facts([['Llamadas', fmt(t.calls)], ['Respuesta típica', fmtMs(t.p50)], ['Las más lentas', fmtMs(t.p95)], t.revenue && ['Ingresos', fmtUsd(t.revenue)], t.cost && ['Coste estimado', fmtUsd(t.cost)]])
    + '<h3>Por qué falla, ' + inPeriod() + '</h3>'
    + (failed(t) + t.muted ? CAUSES.filter(([k]) => k !== 'muted' || t.muted).map(([k, name, text]) => '<div class="cause"><span class="key c-' + k + '"></span><span>' + name + '</span><b>' + fmt(t[k]) + '</b>' + (t[k] ? '<p>' + text + '</p>' : '') + '</div>').join('') : '<p class="soft">Sin fallos registrados.</p>')
    + (said.length ? '<h3>Qué ha dicho últimamente</h3>' + said.map(([text, n]) => '<p class="said"><span>' + esc(text) + '</span><b>' + fmt(n) + '</b></p>').join('')
      + '<p class="note">' + (from.length === 1 ? 'Todos de ' + esc(from[0]) + '.' : 'De ' + esc(listEs(from.length > 3 ? [...from.slice(0, 3), (from.length - 3) + ' más'] : from)) + '.') + ' De los últimos ' + fmt(model.failures.length) + ' fallos.</p>'
      + '<button type="button" class="wide" data-failures="' + esc(t.id) + '">Ver sus fallos</button>' : '');
}

function clientDetail(c) {
  const s = model.sessions.get(c.id), connects = model.connects.get(c.id), fails = model.failures.some((e) => e.client === c.id);
  return '<p class="sub soft">' + fmtPct(c.calls, fromClients('calls')) + ' de las llamadas ' + inPeriod() + '</p>'
    + detailChart()
    + facts([['Llamadas', fmt(c.calls)], ['Conexiones en 7 días', connects === undefined ? 'ninguna' : fmt(connects)], ['Ingresos', fmtUsd(c.revenue)]])
    + (s && s.sessions ? '<h3>Qué hace, en 30 días</h3>'
      + [['Sesiones con llamadas', s.sessions_with_call], ['Repiten tres llamadas parecidas', s.sessions_family_complete], ['Pagan', s.sessions_paid]].map(([k, v]) =>
        '<div class="step"><span>' + k + '</span><i data-w="' + (v ? Math.max(2, (v / s.sessions) * 100).toFixed(1) : 0) + '%"></i><b>' + fmt(v) + '</b></div>').join('')
      + (s.sessions > 100 && s.sessions_family_complete / s.sessions < 0.01 ? '<p class="note">Abre una sesión nueva casi para cada llamada: se comporta como un proceso automático.</p>' : '') : '')
    + (fails ? '<button type="button" class="wide" data-failures="' + esc(c.id) + '">Ver sus fallos</button>' : '');
}
const detailChart = () => '<p class="chart-title">' + (money() ? 'Ingresos' : 'Llamadas') + ' al día <span>en 30 días</span></p><figure class="chart" id="detail-chart"></figure>';

/** En ventanas estrechas la ficha tapa el resto: lo de debajo no recibe ni foco ni toques. */
const overlay = matchMedia('(max-width: 1264px)');
function syncOverlay() {
  const on = overlay.matches && selected !== null;
  $$('.side, .head, #main').forEach((el) => { el.inert = on; });
}

function renderDetail() {
  const row = isPick() && selected !== null && baseRows().find((r) => r.id === selected);
  $('#sheet').classList.toggle('with-detail', !!row);
  if (!row) selected = null;
  syncOverlay();
  if (!row) { setPanel('detail', ''); return; }
  setPanel('detail', '<div><header><h2' + (view === 'tools' ? ' class="mono"' : '') + '>' + esc(clientName(row.id)) + '</h2><button type="button" class="close" data-close="1" aria-label="Cerrar la ficha">' + icon('x') + '</button></header>'
    + (view === 'tools' ? toolDetail(row) : clientDetail(row)) + '</div>');
}

// ---------------------------------------------------------------------------
// Salud y avisos
// ---------------------------------------------------------------------------
function renderHealth() {
  const h = model.health;
  setPanel('alerts', h.problems.map((p) => '<div class="alert" role="alert">' + icon('warning-circle') + '<p><b>' + esc(p.title) + '.</b> ' + esc(p.detail) + '</p>'
    + (p.tool ? '<button type="button" data-failures="' + esc(p.tool) + '">Ver sus fallos</button>' : '') + '</div>').join(''));
  setPanel('health', (h.ok ? icon('check-circle') + '<b>Ninguna rota ahora</b>' : '<span class="bad">' + icon('warning-circle') + '</span><b>' + plural(h.problems.length, 'aviso', 'avisos') + '</b>')
    + (h.lastEvent ? '<p title="' + esc(h.cronOk) + '">Última señal, ' + when(h.lastEvent, model.now) + '.</p>' : '')
    + h.notes.map((note) => '<p>' + esc(note) + '</p>').join(''));
}

function renderControls() {
  $('#title').textContent = VIEWS[view].title;
  $$('[data-view]').forEach((a) => { if (a.dataset.view === view) a.setAttribute('aria-current', 'page'); else a.removeAttribute('aria-current'); });
  $$('[data-days]').forEach((b) => b.setAttribute('aria-pressed', String(Number(b.dataset.days) === state.days)));
  $$('[data-internal]').forEach((b) => b.setAttribute('aria-pressed', String((b.dataset.internal === '1') === state.internal)));
  const here = $('.side a[aria-current]'), bar = here.closest('ul'); // en el movil las secciones se deslizan de lado
  bar.scrollLeft = here.offsetLeft - (bar.clientWidth - here.offsetWidth) / 2;
  $('#period').hidden = !(isPick() || view === 'purchases');
  $('#traffic').hidden = view === 'directories';
}

/** Pinta la vista entera con los datos que haya. */
function render() {
  renderControls();
  if (!model) return;
  safely('alerts', renderHealth);
  safely('overview', renderOverview);
  safely('money', renderMoney);
  safely('table', renderTable);
  safely('detail', renderDetail);
  safely('overview', drawCharts);
}

// ---------------------------------------------------------------------------
// Eventos (delegados)
// ---------------------------------------------------------------------------
const rowOf = (id) => $('#tbody tr[data-id="' + CSS.escape(id) + '"]');

/** Abre la ficha sin que la tabla se mueva de sitio: al estrecharse la hoja, la grafica cambia de alto. */
function openRow(id, focus) {
  const top = $('.table-scroll').getBoundingClientRect().top;
  selected = id;
  renderDetail(); renderRows(false); drawCharts();
  scrollBy(0, $('.table-scroll').getBoundingClientRect().top - top);
  if (overlay.matches) $('.close').focus({ preventScroll: true });
  else if (focus) rowOf(id)?.focus({ preventScroll: true });
}
function closeDetail() {
  const id = selected;
  selected = null;
  renderDetail(); renderRows(false); drawCharts();
  rowOf(id)?.focus({ preventScroll: true });
}
function sortBy(key) {
  const text = ['id', 'tool', 'kind', 'detail', 'client', 'payer', 'via', 'note', 'group'].includes(key);
  sort = sort.key === key ? { key, dir: -sort.dir } : { key, dir: text ? 1 : -1 };
}
/** Cambia de seccion desde la direccion (#clientes): asi funcionan «atrás» y abrir en otra pestana. */
let pendingQuery = '';
function readHash() {
  view = SECTIONS[location.hash.slice(1)] || 'tools';
  query = pendingQuery; pendingQuery = '';
  selected = null; limit = PAGE;
  const [key, dir] = VIEWS[view].sort;
  sort = { key: isPick() ? state.metric : key, dir };
}
window.addEventListener('hashchange', () => { readHash(); render(); scrollTo(0, 0); });

overlay.addEventListener('change', syncOverlay);
document.addEventListener('click', (ev) => {
  if (overlay.matches && selected !== null && !ev.target.closest('.detail')) { closeDetail(); return; }
  const btn = ev.target.closest('button');
  if (!btn) {
    const row = ev.target.closest('tbody.pick tr[data-id]');
    if (row && model) openRow(row.dataset.id, true);
    return;
  }
  const ds = btn.dataset;
  if (ds.signin) { signInAgain(true); return; }
  if (btn.id === 'refresh') { if (btn.getAttribute('aria-disabled') !== 'true') load(true); return; }
  if (ds.internal !== undefined) {
    const on = ds.internal === '1';
    if (state.internal === on) return;
    state.internal = on; saveState(); renderControls();
    load(); // filtro del servidor: hay que volver a pedir
    return;
  }
  if (ds.days) { state.days = Number(ds.days); limit = PAGE; saveState(); render(); return; }
  if (!model) return;
  if (ds.metric) {
    if (state.metric === ds.metric) return;
    if (sort.key === state.metric) sort = { key: ds.metric, dir: -1 };
    else if (sort.key === 'revenue' || sort.key === 'p50') sort = { key: ds.metric, dir: -1 };
    state.metric = ds.metric; saveState(); render();
    $('[data-metric="' + ds.metric + '"]').focus({ preventScroll: true });
  } else if (ds.chart) {
    state.chart = ds.chart; saveState();
    $$('[data-chart]').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.chart === state.chart)));
    drawCharts();
  } else if (ds.sort) {
    sortBy(ds.sort); renderRows(true);
    $('[data-sort="' + ds.sort + '"]').focus({ preventScroll: true });
  } else if (ds.failures) {
    if (view === 'failures') { query = ds.failures; limit = PAGE; $('#search').value = query; renderRows(false); } else { pendingQuery = ds.failures; location.hash = '#fallos'; }
  } else if (ds.more) {
    const first = $$('#tbody tr').length;
    limit += PAGE; renderRows(false);
    const next = $$('#tbody tr')[first];
    if (next) { if (!next.hasAttribute('tabindex')) next.tabIndex = -1; next.focus({ preventScroll: true }); }
  } else if (ds.clear) { query = ''; $('#search').value = ''; renderRows(false); $('#search').focus(); } else if (ds.close) closeDetail();
});
document.addEventListener('input', (ev) => {
  if (ev.target.id !== 'search') return;
  query = ev.target.value; limit = PAGE; renderRows(false);
});
document.addEventListener('keydown', (ev) => {
  if (ev.key === 'Escape' && selected !== null) { closeDetail(); return; }
  const row = ev.target.closest && ev.target.closest('tbody.pick tr[data-id]');
  if (!row) return;
  if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); openRow(row.dataset.id, true); return; }
  const next = ev.key === 'ArrowDown' ? row.nextElementSibling : ev.key === 'ArrowUp' ? row.previousElementSibling : null;
  if (!next || !next.dataset.id) return;
  ev.preventDefault();
  if (selected !== null) { openRow(next.dataset.id, true); rowOf(selected)?.scrollIntoView({ block: 'nearest' }); return; }
  row.tabIndex = -1; next.tabIndex = 0; next.focus();
});

// Las graficas se miden al pintarse: al cambiar el ancho se vuelven a pintar solas.
let resizeTimer = 0, lastWidth = innerWidth;
window.addEventListener('resize', () => {
  if (innerWidth === lastWidth) return; // en el movil, la barra del navegador solo cambia el alto
  lastWidth = innerWidth;
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(() => { if (model) safely('overview', drawCharts); }, 120);
});

// ---------------------------------------------------------------------------
// Carga. load(true) (boton de cargar) pide ?fresh=1 y salta la cache de 5 min
// del servidor; la carga inicial, el cambio de trafico y el refresco al volver a
// la pestana usan la cache. No hay intervalo: cada carga fria son decenas de
// miles de filas leidas en D1 (ver fase 25.8).
// ---------------------------------------------------------------------------
function showLoading(on) {
  const btn = $('#refresh');
  btn.setAttribute('aria-disabled', String(on)); // con `disabled` se perderia el foco del teclado
  btn.setAttribute('aria-busy', String(on));
  $('#main').setAttribute('aria-busy', String(on));
  document.body.classList.toggle('reloading', on && !!model);
  $('#updated').textContent = on ? 'Cargando' : !model ? 'Sin datos' : madridDay(model.now) === madridDay(Date.now()) ? 'Datos de las ' + clock(model.now) : 'Datos de ' + when(model.now, Date.now());
}

async function load(force) {
  const seq = ++loadSeq, internal = state.internal;
  showLoading(true);
  try {
    const params = [];
    if (internal) params.push('include_internal=1');
    if (force === true) params.push('fresh=1');
    // redirect:'manual': si Access ya no tiene sesion, su 302 a otro origen llega
    // como `opaqueredirect` en vez de reventar en un "Failed to fetch" ambiguo.
    const res = await fetch('/analytics/data' + (params.length ? '?' + params.join('&') : ''), { redirect: 'manual' });
    const contentType = res.headers.get('content-type') || '';
    let body = null;
    if (/json/i.test(contentType)) { try { body = await res.json(); } catch (e) { body = null; } }
    if (seq !== loadSeq) return; // hay otra carga en marcha: manda la ultima
    const verdict = classifyDataResponse({ type: res.type, status: res.status, ok: res.ok, contentType }, body);
    if (verdict.kind === 'expired' && force === true && !reloadedForSession) {
      // Se han pedido datos frescos: volver a entrar por Access y cargar en fresco al volver.
      showNotice('info', verdict.message + ' Entrando de nuevo.');
      signInAgain(true);
      return;
    }
    if (verdict.kind !== 'ok') { loadFailed(verdict.message, verdict.kind === 'expired'); return; }
    model = buildModel(body);
    shownInternal = internal;
    reloadedForSession = false;
    const coverage = coverageNotice(body);
    if (coverage) showNotice('danger', coverage);
    else $('#notice').hidden = true;
    lastLoad = Date.now();
    render();
  } catch (e) {
    if (seq !== loadSeq) return;
    const raw = e && e.message ? e.message : String(e);
    // Con redirect:'manual' un TypeError aqui es red caida o CORS, no Access.
    loadFailed(/failed to fetch|networkerror|load failed/i.test(raw) ? 'No se ha podido llegar al servidor. ¿Hay conexión?' : raw, false);
  } finally {
    if (seq === loadSeq) showLoading(false);
  }
}
/** Un fallo al cargar deja a la vista los datos que hubiera, con el trafico al que corresponden. */
function loadFailed(message, signIn) {
  showNotice('danger', message + (model ? ' Lo que ves son los datos anteriores.' : ''), signIn);
  if (!model) { markNotLoaded(); return; }
  state.internal = shownInternal; saveState(); renderControls();
}

readHash();
renderControls();
let reloadFresh = false;
try {
  reloadFresh = sessionStorage.getItem(RELOAD_FRESH_KEY) === '1';
  if (reloadFresh) sessionStorage.removeItem(RELOAD_FRESH_KEY);
} catch (e) { /* private mode */ }
reloadedForSession = reloadFresh;
load(reloadFresh);
document.fonts.ready.then(() => { if (model) safely('overview', drawCharts); });

// Refresco al VOLVER a la pestana, solo si lo que se ve tiene mas de 15 minutos.
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'visible') return;
  if (Date.now() - lastLoad < STALE_MS) return;
  lastLoad = Date.now();
  load();
});
