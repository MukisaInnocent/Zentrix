import { h } from '../core/dom.js';

// Small column charts for the staff console, drawn as SVG with no library. One value axis; hover, touch or the arrow
// keys show every value of a column; a table of the same figures sits under each chart. Colours come from CSS classes.
const NS = 'http://www.w3.org/2000/svg';
function s(tag, attrs = {}, ...children) {
  const el = document.createElementNS(NS, tag);
  for (const [k, v] of Object.entries(attrs)) if (v !== undefined && v !== null) el.setAttribute(k, String(v));
  el.append(...children.filter(Boolean));
  return el;
}

export const compact = n => {
  const a = Math.abs(n);
  if (a >= 1e9) return `${+(n / 1e9).toFixed(1)}B`;
  if (a >= 1e6) return `${+(n / 1e6).toFixed(1)}M`;
  if (a >= 1e4) return `${+(n / 1e3).toFixed(1)}K`;
  return Number(n).toLocaleString();
};

function niceStep(span, count) {
  const raw = span / count;
  const power = 10 ** Math.floor(Math.log10(raw));
  return [1, 2, 5, 10].map(m => m * power).find(step => step >= raw);
}

// A column with rounded corners on its free end only.
function column(x, y0, y1, w) {
  const up = y1 < y0;
  const height = Math.abs(y0 - y1);
  const r = Math.min(4, w / 2, height);
  const d = up ? 1 : -1;
  return `M${x} ${y0} V${y1 + d * r} Q${x} ${y1} ${x + r} ${y1} H${x + w - r} Q${x + w} ${y1} ${x + w} ${y1 + d * r} V${y0} Z`;
}

// data: [{ label, long, values: [..] }]; series: [{ name, cls, negCls }]; format: number -> text.
export function columnChart(box, { data, series, format, title }) {
  const plot = h('div', { class: 'zx-chart__plot', tabindex: '0', role: 'img', 'aria-label': `${title}. Use the left and right arrow keys to read each column; the table below has every figure.` });
  const tip = h('div', { class: 'zx-chart__tip', hidden: true, role: 'status' });
  const legend = series.length > 1
    ? h('div', { class: 'zx-chart__legend' }, series.map(x => h('span', { class: 'zx-chart__key' }, h('i', { class: x.cls, 'aria-hidden': 'true' }), x.name)))
    : null;
  const table = h('details', { class: 'zx-chart__table' }, h('summary', {}, 'Show as a table'),
    h('div', { class: 'zx-table-wrap' }, h('table', { class: 'zx-table' },
      h('thead', {}, h('tr', {}, h('th', { scope: 'col' }, 'Time'), series.map(x => h('th', { scope: 'col' }, x.name)))),
      h('tbody', {}, [...data].reverse().map(d => h('tr', {}, h('td', {}, d.long), d.values.map(v => h('td', { class: 'zx-td-mono' }, format(v)))))))));
  const wasOpen = box.querySelector('details')?.open;
  if (wasOpen) table.open = true;
  box.replaceChildren(...[legend, h('div', { class: 'zx-chart__frame' }, plot, tip), table].filter(Boolean));

  let active = -1;
  let bands = [];
  let geometry = null;
  function select(i) {
    bands[active]?.classList.remove('zx-is-active');
    active = i;
    const d = data[i];
    if (!d) {
      tip.hidden = true;
      return;
    }
    bands[i].classList.add('zx-is-active');
    tip.replaceChildren(h('div', { class: 'zx-chart__tip-title' }, d.long),
      ...series.map((x, j) => h('div', { class: 'zx-chart__tip-row' }, h('i', { class: d.values[j] < 0 && x.negCls ? x.negCls : x.cls, 'aria-hidden': 'true' }), h('strong', {}, format(d.values[j])), h('span', {}, x.name))));
    tip.hidden = false;
    const center = geometry.left + geometry.band * (i + 0.5);
    const half = tip.offsetWidth / 2;
    tip.style.left = `${Math.max(half, Math.min(geometry.width - half, center))}px`;
  }

  function draw() {
    const width = plot.clientWidth;
    if (!width) return;
    const height = 220;
    const left = 52;
    const right = 12;
    const top = 10;
    const bottom = 26;
    const all = data.flatMap(d => d.values);
    const max = Math.max(0, ...all);
    const min = Math.min(0, ...all);
    const step = niceStep(max - min || 4, 4);
    const high = Math.max(Math.ceil(max / step) * step, min < 0 ? 0 : step);
    const low = Math.floor(min / step) * step;
    const y = v => top + ((high - v) / (high - low)) * (height - top - bottom);
    const band = (width - left - right) / Math.max(1, data.length);
    geometry = { left, band, width };
    const gap = 2;
    const w = Math.max(1, Math.min(24, (band * 0.7 - gap * (series.length - 1)) / series.length));
    const group = w * series.length + gap * (series.length - 1);
    const svg = s('svg', { width, height, viewBox: `0 0 ${width} ${height}`, 'aria-hidden': 'true' });
    for (let v = low; v <= high + step / 2; v += step) {
      const t = Math.round(v * 100) / 100;
      svg.append(s('line', { x1: left, x2: width, y1: y(t), y2: y(t), class: t === 0 ? 'zx-chart__base' : 'zx-chart__grid' }),
        s('text', { x: left - 8, y: y(t) + 4, 'text-anchor': 'end', class: 'zx-chart__axis' }, document.createTextNode(compact(t))));
    }
    const every = Math.max(1, Math.ceil(data.length / Math.max(2, Math.floor((width - left - right) / 64))));
    bands = data.map((d, i) => {
      const x = left + band * i;
      const g = s('g', { class: 'zx-chart__band' }, s('rect', { x, y: 0, width: band, height: height - bottom, class: 'zx-chart__hit' }));
      d.values.forEach((v, j) => {
        if (v) g.append(s('path', { d: column(x + (band - group) / 2 + j * (w + gap), y(0), y(v), w), class: v < 0 && series[j].negCls ? series[j].negCls : series[j].cls }));
      });
      if ((data.length - 1 - i) % every === 0) svg.append(s('text', { x: x + band / 2, y: height - 8, 'text-anchor': 'middle', class: 'zx-chart__axis' }, document.createTextNode(d.label)));
      g.addEventListener('pointerenter', () => select(i));
      g.addEventListener('pointerdown', () => select(i));
      svg.append(g);
      return g;
    });
    plot.replaceChildren(svg);
    if (active >= 0) select(active);
  }
  plot.addEventListener('pointerleave', () => select(-1));
  plot.addEventListener('blur', () => select(-1));
  plot.addEventListener('keydown', e => {
    if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
      e.preventDefault();
      select(active < 0 ? data.length - 1 : Math.max(0, Math.min(data.length - 1, active + (e.key === 'ArrowRight' ? 1 : -1))));
    } else if (e.key === 'Escape') select(-1);
  });
  let last = 0;
  const observer = new ResizeObserver(() => {
    if (!plot.isConnected) observer.disconnect();
    else if (plot.clientWidth !== last) {
      last = plot.clientWidth;
      draw();
    }
  });
  observer.observe(plot);
  draw();
}

// One whole split into parts: [{ name, value, text, cls }].
export function splitBar(parts) {
  return h('div', { class: 'av-split' },
    h('div', { class: 'av-split__bar', 'aria-hidden': 'true' }, parts.filter(p => p.value > 0).map(p => {
      const part = h('span', { class: p.cls });
      part.style.flexGrow = String(p.value);
      return part;
    })),
    h('div', { class: 'zx-chart__legend' }, parts.map(p => h('span', { class: 'zx-chart__key' }, h('i', { class: p.cls, 'aria-hidden': 'true' }), p.name, ' ', h('strong', {}, p.text)))));
}
