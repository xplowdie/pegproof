/**
 * Progressive enhancement for charts and the token table. Every page is complete without any of
 * this: the SVG charts and the server-sorted table are the content. uPlot is served from this site
 * (api/public/vendor, versioned path, cached immutable) with Subresource Integrity: a second origin
 * cost phones an extra DNS lookup and TLS handshake before the render-blocking stylesheet. If it
 * fails to load the SVG simply stays.
 */
export const UPLOT_VERSION = '1.6.32';
export const UPLOT_BASE = `/vendor/uplot-${UPLOT_VERSION}`;
export const UPLOT_JS_SRI = 'sha384-Gx3t0zdBAuQOuvvmaLZj7HKEiSgWTAs+VdtNY7wt19QDPTDQjFIwAuXDj0zeN00c';
export const UPLOT_CSS_SRI = 'sha384-IfV0B7MIOYuO95kO9G5ySKPz/85zqFNOAs8iy4tkK5zd9izhJAB8b7lHrwYqqmYE';

export function chartHeadTags(): string {
  return `<link rel="stylesheet" href="${UPLOT_BASE}/uPlot.min.css" integrity="${UPLOT_CSS_SRI}">
<script defer src="${UPLOT_BASE}/uPlot.iife.min.js" integrity="${UPLOT_JS_SRI}"></script>`;
}

/** The uPlot y-axis labels, on the same B / M / k ladder as the server's formatCompact and
 * formatUsd. On a narrow range the short form can give neighbouring ticks the same text (1.29M three
 * times), so decimals are added, up to four more, until every tick reads differently. Plain
 * functions in a string: CHART_SCRIPT embeds them, and the test suite runs them. */
export const TICK_LABELS_JS = `function compact(v, usd, extra) {
    if (v == null || !isFinite(v)) return '';
    var a = Math.abs(v), s = (v < 0 ? '\\u2212' : '') + (usd ? '$' : '');
    var rungs = [[1e9, 'B', 2], [1e6, 'M', 2], [1e3, 'k', 1]];
    for (var i = 0; i < rungs.length; i++) if (a >= rungs[i][0]) return s + (a / rungs[i][0]).toFixed(rungs[i][2] + extra) + rungs[i][1];
    return s + a.toFixed((usd || a < 10 ? 2 : 0) + extra);
  }
  function tickLabels(vals, usd) {
    var out = [];
    for (var extra = 0; extra <= 4; extra++) {
      out = vals.map(function (v) { return compact(v, usd, extra); });
      var distinct = true;
      for (var i = 1; i < out.length; i++) if (out[i] !== '' && out[i] === out[i - 1] && vals[i] !== vals[i - 1]) distinct = false;
      if (distinct) break;
    }
    return out;
  }`;

/** The range buttons a series gets: a range only when the series is longer than it, then All;
 * none at all when fewer than two would remain, since every button would draw the same chart.
 * `x` is in epoch seconds. A plain function in a string, like TICK_LABELS_JS. */
export const CHART_RANGES_JS = `function rangeChoices(x) {
    var span = x.length > 1 ? x[x.length - 1] - x[0] : 0;
    var out = [['7d', 7], ['30d', 30], ['90d', 90]].filter(function (r) { return span > r[1] * 86400; });
    out.push(['All', 0]);
    return out.length < 2 ? [] : out;
  }`;

/** Replaces each figure.chart's SVG with a uPlot chart over the page's #chart-data island, adding
 * the range buttons the series covers. A figure with hatched gaps keeps its SVG: uPlot would
 * draw the break but not the hatching. Colours come from the CSS tokens when a chart is drawn, and
 * every chart is redrawn (keeping its range) when the theme or the system scheme changes. */
export const CHART_SCRIPT = `document.addEventListener('DOMContentLoaded', function () {
  var island = document.getElementById('chart-data');
  if (!island || typeof uPlot === 'undefined') return;
  var data;
  try { data = JSON.parse(island.textContent); } catch (e) { return; }
  var charts = [];
  function token(el, name) { return getComputedStyle(el).getPropertyValue(name).trim(); }
  function axis(c) {
    return { stroke: token(c.fig, '--muted'), grid: { stroke: token(c.fig, '--border'), width: 1 }, ticks: { stroke: token(c.fig, '--border'), width: 1 } };
  }
  /* The time axis: whole UTC days, labelled 2026-10-05 like every other date on the site. */
  var DAY_INCRS = [86400, 172800, 604800, 1209600, 2592000, 7776000, 15552000, 31536000];
  function xAxis(c) {
    var a = axis(c);
    return { stroke: a.stroke, grid: a.grid, ticks: a.ticks, space: 90, incrs: DAY_INCRS, values: function (u, vals) { return vals.map(function (v) { return new Date(v * 1000).toISOString().slice(0, 10); }); } };
  }
  /* The same B / M / k ladder as the server's formatCompact and formatUsd. */
  ${TICK_LABELS_JS}
  ${CHART_RANGES_JS}
  /* The figure's own content width, so a chart never runs past its card on a narrow screen. */
  function plotWidth(fig) {
    var s = getComputedStyle(fig);
    return Math.max(160, Math.floor(fig.clientWidth - (parseFloat(s.paddingLeft) || 0) - (parseFloat(s.paddingRight) || 0)));
  }
  /* Wide enough for the widest label uPlot is about to draw, so none is clipped. */
  function axisSize(u, values) {
    var m = 0;
    (values || []).forEach(function (v) { m = Math.max(m, String(v).length); });
    return Math.max(40, Math.ceil(m * 7) + 16);
  }
  function yAxis(c) {
    var a = axis(c);
    var usd = c.fig.getAttribute('data-unit') === 'usd';
    return { stroke: a.stroke, grid: a.grid, ticks: a.ticks, size: axisSize, values: function (u, vals) { return tickLabels(vals, usd); } };
  }
  function draw(c) {
    var range = c.plot ? { min: c.plot.scales.x.min, max: c.plot.scales.x.max } : null;
    if (c.plot) c.plot.destroy();
    c.plot = new uPlot({
      width: plotWidth(c.fig),
      height: 220,
      legend: { show: false },
      scales: { x: { time: true } },
      axes: [xAxis(c), yAxis(c)],
      series: [{}, { label: c.d.label, stroke: getComputedStyle(c.fig).color, width: 1.5 }]
    }, [c.d.x, c.d.y], c.host);
    if (range && range.min != null && range.max != null) c.plot.setScale('x', range);
  }
  document.querySelectorAll('figure.chart[data-chart]').forEach(function (fig) {
    var d = data[fig.getAttribute('data-chart')];
    var svg = fig.querySelector('svg');
    if (!d || !svg || d.x.length < 2 || fig.hasAttribute('data-has-gaps')) return;
    var host = document.createElement('div');
    fig.insertBefore(host, svg);
    svg.style.display = 'none';
    var c = { fig: fig, d: d, host: host, plot: null };
    draw(c);
    charts.push(c);
    var choices = rangeChoices(c.d.x);
    if (choices.length === 0) return;
    var bar = document.createElement('div');
    bar.className = 'range';
    bar.setAttribute('role', 'group');
    bar.setAttribute('aria-label', 'Range');
    choices.forEach(function (r) {
      var b = document.createElement('button');
      b.type = 'button';
      b.className = 'seg-btn';
      b.textContent = r[0];
      b.setAttribute('aria-pressed', r[1] === 0 ? 'true' : 'false');
      b.addEventListener('click', function () {
        var max = c.d.x[c.d.x.length - 1];
        c.plot.setScale('x', { min: r[1] ? Math.max(c.d.x[0], max - r[1] * 86400) : c.d.x[0], max: max });
        bar.querySelectorAll('button').forEach(function (o) { o.setAttribute('aria-pressed', o === b ? 'true' : 'false'); });
      });
      bar.appendChild(b);
    });
    fig.insertBefore(bar, host);
  });
  function redrawAll() { charts.forEach(draw); }
  var resizing = null;
  window.addEventListener('resize', function () {
    clearTimeout(resizing);
    resizing = setTimeout(function () {
      charts.forEach(function (c) {
        var w = plotWidth(c.fig);
        if (c.plot && w !== c.plot.width) c.plot.setSize({ width: w, height: 220 });
      });
    }, 100);
  });
  /* A chart drawn inside a closed fold measured no width; opening the fold sizes it to its card. */
  document.querySelectorAll('details').forEach(function (d) {
    d.addEventListener('toggle', function () {
      if (!d.open) return;
      charts.forEach(function (c) {
        if (!d.contains(c.fig)) return;
        var w = plotWidth(c.fig);
        if (c.plot && w !== c.plot.width) c.plot.setSize({ width: w, height: 220 });
      });
    });
  });
  document.addEventListener('pegproof-theme', redrawAll);
  if (window.matchMedia) {
    var scheme = window.matchMedia('(prefers-color-scheme: dark)');
    if (scheme.addEventListener) scheme.addEventListener('change', redrawAll);
  }
});`;

/** The all-tokens table's enhancements: the filter (input#token-filter), the chips
 * (#token-chips), the header sort buttons (th[data-sort]) and the pager (#tokens-more: 50 rows,
 * then every row, as after a click on a link to #all-tokens). Everything starts hidden or inert, so without this script the table
 * shows every row in its server order. Rows carry their sort and filter keys as data attributes;
 * the server order (data-order) is the ≈ USD sort, and a missing value sorts last either way. */
export const TABLE_SCRIPT = `(function () {
  var input = document.getElementById('token-filter');
  var table = document.getElementById('tokens');
  if (!input || !table) return;
  var body = table.tBodies[0];
  var chips = document.getElementById('token-chips');
  var more = document.getElementById('tokens-more');
  var shown = document.getElementById('tokens-shown');
  var FIRST = 50;
  var LABEL = { ticker: 'ticker', shares: 'shares', usd: 'value estimate', change: '7-day change' };
  var state = { q: '', chip: 'all', key: 'usd', dir: 'desc', limit: FIRST };
  input.hidden = false;
  if (chips) chips.hidden = false;
  function matches(r) {
    if (state.q !== '' && (r.getAttribute('data-search') || '').indexOf(state.q) === -1) return false;
    if (state.chip === 'priced') return r.getAttribute('data-priced') === '1';
    if (state.chip === 'up' || state.chip === 'down') return r.getAttribute('data-move') === state.chip;
    if (state.chip === 'attn') return r.getAttribute('data-attn') === '1';
    return true;
  }
  function apply() {
    var total = 0, n = 0;
    Array.prototype.forEach.call(body.rows, function (r) {
      var ok = matches(r);
      if (ok) total++;
      var show = ok && n < state.limit;
      if (show) n++;
      r.hidden = !show;
    });
    if (shown) shown.textContent = 'Showing ' + n + ' of ' + total + ', sorted by ' + LABEL[state.key];
    if (more) more.hidden = n >= total;
  }
  function order(r) { return parseFloat(r.getAttribute('data-order')); }
  function compare(a, b) {
    var k = state.key, sign = state.dir === 'asc' ? 1 : -1, c;
    if (k === 'usd') c = order(b) - order(a);
    else if (k === 'ticker') c = String(a.getAttribute('data-ticker')).localeCompare(String(b.getAttribute('data-ticker')));
    else {
      var x = a.getAttribute('data-' + k), y = b.getAttribute('data-' + k);
      if (x === '' || y === '') return x === y ? order(a) - order(b) : x === '' ? 1 : -1;
      c = parseFloat(x) - parseFloat(y);
    }
    return c * sign || order(a) - order(b);
  }
  var heads = table.querySelectorAll('th[data-sort]');
  function mark() {
    Array.prototype.forEach.call(heads, function (th) {
      var on = th.getAttribute('data-sort') === state.key;
      var btn = th.querySelector('button');
      var ind = th.querySelector('.sort-ind');
      if (on) th.setAttribute('aria-sort', state.dir === 'asc' ? 'ascending' : 'descending');
      else th.removeAttribute('aria-sort');
      if (btn) btn.classList.toggle('on', on);
      if (ind) ind.textContent = on ? (state.dir === 'asc' ? '↑' : '↓') : '↕';
    });
  }
  Array.prototype.forEach.call(heads, function (th) {
    var btn = th.querySelector('button');
    if (!btn) return;
    btn.addEventListener('click', function () {
      var key = th.getAttribute('data-sort');
      if (key === state.key) state.dir = state.dir === 'asc' ? 'desc' : 'asc';
      else { state.key = key; state.dir = key === 'ticker' ? 'asc' : 'desc'; }
      var rows = Array.prototype.slice.call(body.rows);
      rows.sort(compare);
      rows.forEach(function (r) { body.appendChild(r); });
      mark();
      apply();
    });
  });
  input.addEventListener('input', function () {
    state.q = input.value.trim().toLowerCase();
    state.limit = FIRST;
    apply();
  });
  if (chips) chips.addEventListener('click', function (e) {
    var b = e.target && e.target.closest ? e.target.closest('button[data-chip]') : null;
    if (!b) return;
    state.chip = b.getAttribute('data-chip');
    state.limit = FIRST;
    chips.querySelectorAll('button[data-chip]').forEach(function (c) { c.setAttribute('aria-pressed', String(c === b)); });
    apply();
  });
  if (more) more.addEventListener('click', function () {
    state.limit = body.rows.length;
    apply();
  });
  // "See all N in the table below" keeps its jump to the table and lifts the pager.
  document.querySelectorAll('a[href="#all-tokens"]').forEach(function (a) {
    a.addEventListener('click', function () { state.limit = body.rows.length; apply(); });
  });
  apply();
})();`;
