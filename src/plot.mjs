/**
 * plot.mjs — minimal canvas plotting, purpose-built for this model.
 *
 * No charting library: the page must work offline from a file:// URL, and
 * inlining a general-purpose library would dominate the file size for four
 * known figure types. ~400 lines buys exact control over the per-segment
 * subplot stack, and canvas gives PNG export for free.
 *
 * Colours come from CSS custom properties so light/dark mode is handled in one
 * place. The categorical order is the validated palette order; hues are
 * assigned to cell types by a fixed map so colour follows the entity, never
 * its position in the current selection.
 */

const DPR = () => Math.min(window.devicePixelRatio || 1, 2);

export function cssVar(name) {
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim();
}

/**
 * Darken (f < 1) or lighten (f > 1) a #rrggbb colour, for outlines that have
 * to stay visible against a pale fill. The class palette contains a yellow
 * whose contrast with the page background is about 1.2:1, so an outline drawn
 * in the background colour — which is what separates adjacent blocks — leaves
 * that one class with no visible edge at all. Non-hex input is returned
 * untouched rather than guessed at.
 */
/**
 * Relative luminance of a #rrggbb colour, 0–1, for deciding whether a label
 * drawn on top of it should be light or dark. Returns 0.5 — "don't know, treat
 * as mid" — for anything that is not a plain hex.
 */
export function lum(col) {
  const m = /^#([0-9a-f]{6})$/i.exec((col || '').trim());
  if (!m) return 0.5;
  const v = parseInt(m[1], 16);
  const f = [(v >> 16) & 255, (v >> 8) & 255, v & 255].map((c) => {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * f[0] + 0.7152 * f[1] + 0.0722 * f[2];
}

export function shade(col, f) {
  const m = /^#([0-9a-f]{6})$/i.exec((col || '').trim());
  if (!m) return col;
  const v = parseInt(m[1], 16);
  const ch = [(v >> 16) & 255, (v >> 8) & 255, v & 255]
    .map((c) => Math.max(0, Math.min(255, Math.round(c * f))));
  return `rgb(${ch[0]},${ch[1]},${ch[2]})`;
}

/** Parse '#rrggbb' or 'rgb(r,g,b)' to [r,g,b]; null if neither. */
function rgbOf(col) {
  const t = String(col || '').trim();
  const h = /^#([0-9a-f]{6})$/i.exec(t);
  if (h) { const v = parseInt(h[1], 16); return [(v >> 16) & 255, (v >> 8) & 255, v & 255]; }
  const r = /^rgba?\(([^)]+)\)/i.exec(t);
  if (r) {
    const n = r[1].split(',').map((x) => parseFloat(x));
    if (n.length >= 3 && n.every((x) => Number.isFinite(x))) return [n[0], n[1], n[2]];
  }
  return null;
}

/**
 * Blend `col` k of the way towards `target`.
 *
 * Used for the weaker half of a split bar, in place of multiplying the
 * channels up. Multiplying clamps at 255, and a colour that is already light
 * (the yellow, the cyan) clamps on two channels at once and lands near white
 * with a different hue from where it started \u2014 which breaks the one thing
 * the class colours are for. Mixing towards the page keeps the hue and weakens
 * it, and works in both themes: towards a white page a pastel, towards a dark
 * one a dimmed tone.
 */
export function mix(col, target, k) {
  const a = rgbOf(col), b = rgbOf(target);
  if (!a || !b) return col;
  const c = a.map((v, i) => Math.round(v + (b[i] - v) * k));
  return `rgb(${c[0]},${c[1]},${c[2]})`;
}

/** Fixed hue assignment. Colour follows the cell, not the selection order. */
export const CELL_SLOT = {
  EF: 1, EB: 3, I: 8, MNL: 2, Canon: 7, A27l: 5, GVLI: 4, ThDN: 6,
  A06a: 4, A06c: 4, A31d: 4, A31k: 4, A02l: 6,
  CF: 1, CH: 3, DIF: 7, DIB: 7, DWF: 4, DWB: 4, DH: 5,
  // In a six-pool trace stack every pool is on screen at once, so they each
  // need their own slot; grouping them by axis made four of the six share two
  // colours and the stack unreadable. MN-DL keeps MNL's orange, being what MNL
  // became, and MN-T keeps the odd-one-out red.
  'MN-DL': 2, 'MN-VL': 4, 'MN-DO': 5, 'MN-VO': 3, 'MN-VA': 6, 'MN-T': 8, A14a: 7,
};

export function cellColour(name) {
  const slot = CELL_SLOT[name] || 1;
  return cssVar(`--series-${slot}`);
}

/** Prepare a canvas for crisp drawing at the element's CSS size. */
/*
 * When set, every figure draws into a recorder instead of onto its canvas.
 *
 * This is the single place a figure obtains its context, which is why the
 * vector export hooks in here rather than in fifteen drawing functions: the
 * drawing code is handed an object with the same methods and never learns the
 * difference. The hook is installed for one render pass and taken out again.
 */
let CAPTURE = null;

/** Install (or clear, with null) the capture hook. See exportfig.mjs. */
export function setCaptureHook(fn) { CAPTURE = fn; }

export function setupCanvas(cv, cssHeight) {
  /*
   * The capture branch returns BEFORE anything touches the element: resizing
   * a canvas clears it, so a capture pass that sized the real canvas would
   * wipe the figure the person is looking at and leave the tab blank if the
   * export then failed.
   */
  if (CAPTURE) {
    const rec = CAPTURE(cv, cssHeight);
    if (rec) return rec;
  }
  const dpr = DPR();
  const w = cv.clientWidth || 800;
  cv.style.height = `${cssHeight}px`;
  cv.width = Math.round(w * dpr);
  cv.height = Math.round(cssHeight * dpr);
  const ctx = cv.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, w, cssHeight);
  return { ctx, w, h: cssHeight };
}

function niceTicks(lo, hi, target = 5) {
  if (!(isFinite(lo) && isFinite(hi)) || hi <= lo) return [lo];
  const span = hi - lo;
  const raw = span / target;
  const mag = Math.pow(10, Math.floor(Math.log10(raw)));
  const norm = raw / mag;
  const step = (norm < 1.5 ? 1 : norm < 3 ? 2 : norm < 7 ? 5 : 10) * mag;
  const out = [];
  for (let v = Math.ceil(lo / step) * step; v <= hi + step * 1e-9; v += step) out.push(v);
  return out;
}

function fmt(v) {
  const a = Math.abs(v);
  if (a === 0) return '0';
  if (a >= 1000 || a < 0.01) return v.toExponential(1);
  if (a >= 100) return v.toFixed(0);
  if (a >= 10) return v.toFixed(1);
  return v.toFixed(2);
}

/**
 * A stack of per-segment subplots sharing one x axis.
 *
 * panels: [{ label, series: [{ name, data, colour, dashed }] }]
 * Every panel shares the y range when `commonY` is set, which it always is for
 * unbounded read-outs like dF/F0 — otherwise a weak segment autoscales to look
 * as active as a strong one.
 */
export function drawStack(cv, { t, panels, yLabel, commonY = true, yRange = null,
  panelHeight = 74, title = null }) {
  const padL = 58, padR = 14, padT = title ? 24 : 8, padB = 34, gap = 5;
  const n = panels.length;
  const H = padT + padB + n * panelHeight + (n - 1) * gap;
  const { ctx, w } = setupCanvas(cv, H);
  const plotW = w - padL - padR;

  const ink = cssVar('--text-primary');
  const ink2 = cssVar('--text-secondary');
  const muted = cssVar('--text-muted');
  const grid = cssVar('--grid');
  const border = cssVar('--border');

  // shared y range
  let lo = Infinity, hi = -Infinity;
  if (yRange) { [lo, hi] = yRange; }
  else {
    for (const p of panels) for (const s of p.series) {
      for (let i = 0; i < s.data.length; i++) {
        const v = s.data[i];
        if (v < lo) lo = v; if (v > hi) hi = v;
      }
    }
    if (!isFinite(lo)) { lo = 0; hi = 1; }
    if (hi - lo < 1e-9) { hi = lo + 1; }
    const m = (hi - lo) * 0.06; lo -= m; hi += m;
  }

  const t0 = t[0], t1 = t[t.length - 1];
  const X = (s) => padL + ((s - t0) / Math.max(t1 - t0, 1e-9)) * plotW;

  if (title) {
    ctx.fillStyle = ink; ctx.font = `600 12px ${cssVar('--sans') || 'sans-serif'}`;
    ctx.textAlign = 'left'; ctx.textBaseline = 'alphabetic';
    ctx.fillText(title, padL, 15);
  }

  const xticks = niceTicks(t0, t1, 8);

  panels.forEach((p, pi) => {
    const yTop = padT + pi * (panelHeight + gap);
    const yBot = yTop + panelHeight;
    let pLo = lo, pHi = hi;
    if (!commonY) {
      pLo = Infinity; pHi = -Infinity;
      for (const s of p.series) for (let i = 0; i < s.data.length; i++) {
        const v = s.data[i]; if (v < pLo) pLo = v; if (v > pHi) pHi = v;
      }
      if (!isFinite(pLo)) { pLo = 0; pHi = 1; }
      if (pHi - pLo < 1e-9) pHi = pLo + 1;
      const m = (pHi - pLo) * 0.06; pLo -= m; pHi += m;
    }
    const Y = (v) => yBot - ((v - pLo) / (pHi - pLo)) * panelHeight;

    // panel frame + gridlines
    ctx.strokeStyle = grid; ctx.lineWidth = 1;
    ctx.beginPath();
    for (const xt of xticks) { const x = Math.round(X(xt)) + 0.5; ctx.moveTo(x, yTop); ctx.lineTo(x, yBot); }
    ctx.stroke();

    ctx.strokeStyle = border;
    ctx.beginPath();
    ctx.moveTo(padL + 0.5, yTop); ctx.lineTo(padL + 0.5, yBot); ctx.lineTo(w - padR, yBot);
    ctx.stroke();

    // y ticks: just bottom and top of the panel, to stay recessive
    ctx.fillStyle = muted; ctx.font = `10px ${cssVar('--mono') || 'monospace'}`;
    ctx.textAlign = 'right'; ctx.textBaseline = 'middle';
    ctx.fillText(fmt(pHi), padL - 6, yTop + 5);
    ctx.fillText(fmt(pLo), padL - 6, yBot - 5);

    // direct panel label (the relief for sub-3:1 series colours in light mode)
    ctx.fillStyle = ink2; ctx.font = `600 11px ${cssVar('--sans') || 'sans-serif'}`;
    ctx.textAlign = 'left'; ctx.textBaseline = 'top';
    ctx.fillText(p.label, padL + 6, yTop + 3);

    // series
    for (const s of p.series) {
      ctx.strokeStyle = s.colour; ctx.lineWidth = 1.6;
      ctx.setLineDash(s.dashed ? [3.5, 2.5] : []);
      ctx.beginPath();
      const step = Math.max(1, Math.floor(s.data.length / (plotW * 2)));
      let started = false;
      for (let i = 0; i < s.data.length; i += step) {
        const x = X(t[i]), y = Y(s.data[i]);
        if (!started) { ctx.moveTo(x, y); started = true; } else ctx.lineTo(x, y);
      }
      ctx.stroke();
      ctx.setLineDash([]);
    }
  });

  // x axis
  const yAxis = padT + n * panelHeight + (n - 1) * gap;
  ctx.fillStyle = muted; ctx.font = `10px ${cssVar('--mono') || 'monospace'}`;
  ctx.textAlign = 'center'; ctx.textBaseline = 'top';
  for (const xt of xticks) ctx.fillText(fmt(xt), X(xt), yAxis + 6);
  ctx.fillStyle = ink2; ctx.font = `11px ${cssVar('--sans') || 'sans-serif'}`;
  ctx.fillText('time (s)', padL + plotW / 2, yAxis + 20);

  // y axis label, rotated
  ctx.save();
  ctx.translate(13, padT + (yAxis - padT) / 2);
  ctx.rotate(-Math.PI / 2);
  ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
  ctx.fillStyle = ink2; ctx.font = `11px ${cssVar('--sans') || 'sans-serif'}`;
  ctx.fillText(yLabel, 0, 0);
  ctx.restore();

  return { padL, padR, padT, padB, plotW, panelHeight, gap, n, X, t0, t1, H };
}

/**
 * Kymograph: segment x time heat map.
 * Sequential encoding, one hue light->dark (never a rainbow).
 */
export function drawKymo(cv, { t, rows, rowLabels, title, vmin = null, vmax = null,
  unit = 'mV', rowHeight = 20 }) {
  const padL = 44, padR = 74, padT = 24, padB = 32;
  const H = padT + padB + rows.length * rowHeight;
  const { ctx, w } = setupCanvas(cv, H);
  const plotW = Math.max(10, w - padL - padR);

  let lo = vmin, hi = vmax;
  if (lo === null || hi === null) {
    lo = Infinity; hi = -Infinity;
    for (const r of rows) for (let i = 0; i < r.length; i++) {
      if (r[i] < lo) lo = r[i]; if (r[i] > hi) hi = r[i];
    }
  }
  if (!isFinite(lo) || hi - lo < 1e-12) { lo = 0; hi = 1; }

  // blue sequential ramp, step 100 -> 700
  const RAMP = ['#cde2fb', '#b7d3f6', '#9ec5f4', '#86b6ef', '#6da7ec', '#5598e7',
    '#3987e5', '#2a78d6', '#256abf', '#1c5cab', '#184f95', '#104281', '#0d366b'];
  const rampAt = (f) => {
    const x = Math.min(0.999999, Math.max(0, f)) * (RAMP.length - 1);
    const i = Math.floor(x), frac = x - i;
    const a = RAMP[i], b = RAMP[Math.min(i + 1, RAMP.length - 1)];
    const p = (h) => [parseInt(h.slice(1, 3), 16), parseInt(h.slice(3, 5), 16), parseInt(h.slice(5, 7), 16)];
    const [r1, g1, b1] = p(a), [r2, g2, b2] = p(b);
    return [Math.round(r1 + (r2 - r1) * frac), Math.round(g1 + (g2 - g1) * frac),
      Math.round(b1 + (b2 - b1) * frac)];
  };

  const dpr = DPR();
  const pxW = Math.max(1, Math.round(plotW * dpr));
  const pxRow = Math.max(1, Math.round(rowHeight * dpr));
  const img = ctx.createImageData(pxW, pxRow * rows.length);
  const nT = rows[0] ? rows[0].length : 0;

  for (let r = 0; r < rows.length; r++) {
    const row = rows[r];
    for (let x = 0; x < pxW; x++) {
      const i0 = Math.floor(x / pxW * nT);
      const i1 = Math.max(i0 + 1, Math.floor((x + 1) / pxW * nT));
      let m = -Infinity;
      for (let i = i0; i < i1 && i < nT; i++) if (row[i] > m) m = row[i];
      if (!isFinite(m)) m = lo;
      const [cr, cg, cb] = rampAt((m - lo) / (hi - lo));
      for (let y = 0; y < pxRow; y++) {
        const o = ((r * pxRow + y) * pxW + x) * 4;
        img.data[o] = cr; img.data[o + 1] = cg; img.data[o + 2] = cb; img.data[o + 3] = 255;
      }
    }
  }
  ctx.save();
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.putImageData(img, Math.round(padL * dpr), Math.round(padT * dpr));
  ctx.restore();

  const ink = cssVar('--text-primary'), ink2 = cssVar('--text-secondary');
  const muted = cssVar('--text-muted'), border = cssVar('--border');

  ctx.fillStyle = ink; ctx.font = `600 12px ${cssVar('--sans') || 'sans-serif'}`;
  ctx.textAlign = 'left'; ctx.textBaseline = 'alphabetic';
  ctx.fillText(title, padL, 15);

  ctx.strokeStyle = border; ctx.lineWidth = 1;
  ctx.strokeRect(padL + 0.5, padT + 0.5, plotW - 1, rows.length * rowHeight - 1);

  ctx.fillStyle = ink2; ctx.font = `10.5px ${cssVar('--mono') || 'monospace'}`;
  ctx.textAlign = 'right'; ctx.textBaseline = 'middle';
  rowLabels.forEach((lab, i) => ctx.fillText(lab, padL - 6, padT + i * rowHeight + rowHeight / 2));

  const t0 = t[0], t1 = t[t.length - 1];
  ctx.fillStyle = muted; ctx.textAlign = 'center'; ctx.textBaseline = 'top';
  ctx.font = `10px ${cssVar('--mono') || 'monospace'}`;
  for (const xt of niceTicks(t0, t1, 8)) {
    const x = padL + ((xt - t0) / Math.max(t1 - t0, 1e-9)) * plotW;
    ctx.fillText(fmt(xt), x, padT + rows.length * rowHeight + 6);
  }
  ctx.fillStyle = ink2; ctx.font = `11px ${cssVar('--sans') || 'sans-serif'}`;
  ctx.fillText('time (s)', padL + plotW / 2, padT + rows.length * rowHeight + 19);

  // colour bar
  const cbX = w - padR + 14, cbW = 12, cbH = rows.length * rowHeight;
  for (let y = 0; y < cbH; y++) {
    const [r, g, b] = rampAt(1 - y / cbH);
    ctx.fillStyle = `rgb(${r},${g},${b})`;
    ctx.fillRect(cbX, padT + y, cbW, 1);
  }
  ctx.strokeStyle = border; ctx.strokeRect(cbX + 0.5, padT + 0.5, cbW - 1, cbH - 1);
  ctx.fillStyle = muted; ctx.font = `10px ${cssVar('--mono') || 'monospace'}`;
  ctx.textAlign = 'left'; ctx.textBaseline = 'middle';
  ctx.fillText(fmt(hi), cbX + cbW + 4, padT + 5);
  ctx.fillText(fmt(lo), cbX + cbW + 4, padT + cbH - 5);
  ctx.save();
  ctx.translate(cbX + cbW + 30, padT + cbH / 2); ctx.rotate(-Math.PI / 2);
  ctx.textAlign = 'center'; ctx.fillStyle = ink2;
  ctx.font = `10.5px ${cssVar('--sans') || 'sans-serif'}`;
  ctx.fillText(unit, 0, 0);
  ctx.restore();

  return { padL, padT, plotW, rowHeight, nRows: rows.length, t0, t1 };
}

/** Legend rendered as HTML above a plot — identity is never colour-alone. */
export function legendHTML(items) {
  if (!items.length) return '';
  return `<div style="display:flex;flex-wrap:wrap;gap:4px 16px;margin:0 0 8px;font-size:12px;">` +
    items.map((it) => `<span style="display:inline-flex;align-items:center;gap:6px;color:var(--text-secondary)">
      <span style="width:14px;height:0;border-top:${it.dashed ? '2px dashed' : '2px solid'} ${it.colour};display:inline-block"></span>
      ${it.label}</span>`).join('') + `</div>`;
}

/**
 * XY plot for sweep results: a metric against the swept variable.
 * Categorical x when `xTicks` are supplied, numeric otherwise.
 */
export function drawXY(cv, { x, y, xLabel, yLabel, xTicks = null, title = null,
  colour = null, height = 300 }) {
  const padL = 68, padR = 18, padT = title ? 28 : 14, padB = 56;
  const { ctx, w } = setupCanvas(cv, height);
  const plotW = w - padL - padR, plotH = height - padT - padB;
  const ink = cssVar('--text-primary'), ink2 = cssVar('--text-secondary');
  const muted = cssVar('--text-muted'), grid = cssVar('--grid'), border = cssVar('--border');
  const col = colour || cssVar('--series-1');

  const good = y.map((v) => Number.isFinite(v));
  let ylo = Infinity, yhi = -Infinity;
  y.forEach((v, i) => { if (good[i]) { if (v < ylo) ylo = v; if (v > yhi) yhi = v; } });
  if (!isFinite(ylo)) { ylo = 0; yhi = 1; }
  if (yhi - ylo < 1e-9) { ylo -= 0.5; yhi += 0.5; }
  const m = (yhi - ylo) * 0.12; ylo -= m; yhi += m;

  let xlo = Math.min(...x), xhi = Math.max(...x);
  if (xhi - xlo < 1e-9) { xlo -= 0.5; xhi += 0.5; }
  const X = (v) => padL + ((v - xlo) / (xhi - xlo)) * plotW;
  const Y = (v) => padT + plotH - ((v - ylo) / (yhi - ylo)) * plotH;

  if (title) {
    ctx.fillStyle = ink; ctx.font = `600 12px ${cssVar('--sans') || 'sans-serif'}`;
    ctx.textAlign = 'left'; ctx.textBaseline = 'alphabetic';
    ctx.fillText(title, padL, 17);
  }

  const yt = niceTicks(ylo, yhi, 5);
  ctx.strokeStyle = grid; ctx.lineWidth = 1; ctx.beginPath();
  for (const v of yt) { const yy = Math.round(Y(v)) + 0.5; ctx.moveTo(padL, yy); ctx.lineTo(padL + plotW, yy); }
  ctx.stroke();
  ctx.fillStyle = muted; ctx.font = `10px ${cssVar('--mono') || 'monospace'}`;
  ctx.textAlign = 'right'; ctx.textBaseline = 'middle';
  for (const v of yt) ctx.fillText(fmt(v), padL - 7, Y(v));

  ctx.strokeStyle = border; ctx.beginPath();
  ctx.moveTo(padL + 0.5, padT); ctx.lineTo(padL + 0.5, padT + plotH);
  ctx.lineTo(padL + plotW, padT + plotH); ctx.stroke();

  // connect in x order
  const order = x.map((v, i) => i).filter((i) => good[i]).sort((a, b) => x[a] - x[b]);
  ctx.strokeStyle = col; ctx.lineWidth = 2; ctx.beginPath();
  order.forEach((i, k) => { const px = X(x[i]), py = Y(y[i]); if (k === 0) ctx.moveTo(px, py); else ctx.lineTo(px, py); });
  ctx.stroke();
  for (const i of order) {
    ctx.beginPath(); ctx.arc(X(x[i]), Y(y[i]), 4.5, 0, Math.PI * 2);
    ctx.fillStyle = col; ctx.fill();
    ctx.strokeStyle = cssVar('--surface-1'); ctx.lineWidth = 2; ctx.stroke();
  }
  // missing values marked, not silently dropped
  y.forEach((v, i) => {
    if (good[i]) return;
    const px = X(x[i]);
    ctx.strokeStyle = muted; ctx.lineWidth = 1; ctx.setLineDash([2, 3]);
    ctx.beginPath(); ctx.moveTo(px, padT); ctx.lineTo(px, padT + plotH); ctx.stroke();
    ctx.setLineDash([]);
    ctx.fillStyle = muted; ctx.font = `9px ${cssVar('--sans') || 'sans-serif'}`;
    ctx.textAlign = 'center'; ctx.textBaseline = 'top';
    ctx.fillText('n/a', px, padT + 3);
  });

  ctx.fillStyle = muted; ctx.font = `10px ${cssVar('--sans') || 'sans-serif'}`;
  ctx.textAlign = 'center'; ctx.textBaseline = 'top';
  if (xTicks) {
    xTicks.forEach((t, i) => {
      if (!Number.isFinite(x[i])) return;
      ctx.save(); ctx.translate(X(x[i]), padT + plotH + 8); ctx.rotate(-Math.PI / 5);
      ctx.textAlign = 'right'; ctx.textBaseline = 'middle'; ctx.fillText(t, 0, 0); ctx.restore();
    });
  } else {
    for (const v of niceTicks(xlo, xhi, 6)) ctx.fillText(fmt(v), X(v), padT + plotH + 8);
  }
  ctx.fillStyle = ink2; ctx.font = `11px ${cssVar('--sans') || 'sans-serif'}`;
  ctx.textAlign = 'center'; ctx.textBaseline = 'alphabetic';
  ctx.fillText(xLabel, padL + plotW / 2, height - 6);
  ctx.save(); ctx.translate(16, padT + plotH / 2); ctx.rotate(-Math.PI / 2);
  ctx.textAlign = 'center'; ctx.textBaseline = 'middle'; ctx.fillText(yLabel, 0, 0); ctx.restore();
}

/** Event raster: one row per event type, events as bars along a time axis. */
export function drawEventRaster(cv, { events, t0, t1, types, colours, rowH = 30, title = null }) {
  const padL = 128, padR = 20, padT = title ? 28 : 12, padB = 40;
  const H = padT + padB + types.length * rowH;
  const { ctx, w } = setupCanvas(cv, H);
  const plotW = w - padL - padR;
  const X = (s) => padL + ((s - t0) / Math.max(t1 - t0, 1e-9)) * plotW;
  const ink = cssVar('--text-primary'), ink2 = cssVar('--text-secondary');
  const muted = cssVar('--text-muted'), grid = cssVar('--grid'), border = cssVar('--border');

  if (title) {
    ctx.fillStyle = ink; ctx.font = `600 12px ${cssVar('--sans') || 'sans-serif'}`;
    ctx.textAlign = 'left'; ctx.textBaseline = 'alphabetic';
    ctx.fillText(title, padL, 17);
  }
  const xt = niceTicks(t0, t1, 9);
  ctx.strokeStyle = grid; ctx.lineWidth = 1; ctx.beginPath();
  for (const v of xt) { const x = Math.round(X(v)) + 0.5; ctx.moveTo(x, padT); ctx.lineTo(x, padT + types.length * rowH); }
  ctx.stroke();

  types.forEach((ty, i) => {
    const y = padT + i * rowH;
    ctx.strokeStyle = border; ctx.lineWidth = 1;
    ctx.beginPath(); ctx.moveTo(padL, y + rowH - 0.5); ctx.lineTo(padL + plotW, y + rowH - 0.5); ctx.stroke();
    ctx.fillStyle = ink2; ctx.font = `11px ${cssVar('--sans') || 'sans-serif'}`;
    ctx.textAlign = 'right'; ctx.textBaseline = 'middle';
    ctx.fillText(ty, padL - 10, y + rowH / 2);
    const col = cssVar(colours[ty]) || cssVar('--series-1');
    for (const e of events) {
      if (e.type !== ty) continue;
      const x = X(e.t0);
      const wBar = Math.max(2.5, X(e.t1 ?? e.t0) - x);
      ctx.fillStyle = col;
      ctx.globalAlpha = 0.85;
      ctx.fillRect(x, y + 5, wBar, rowH - 12);
      ctx.globalAlpha = 1;
    }
  });
  ctx.strokeStyle = border;
  ctx.beginPath(); ctx.moveTo(padL + 0.5, padT); ctx.lineTo(padL + 0.5, padT + types.length * rowH); ctx.stroke();
  ctx.fillStyle = muted; ctx.font = `10px ${cssVar('--mono') || 'monospace'}`;
  ctx.textAlign = 'center'; ctx.textBaseline = 'top';
  for (const v of xt) ctx.fillText(fmt(v), X(v), padT + types.length * rowH + 6);
  ctx.fillStyle = ink2; ctx.font = `11px ${cssVar('--sans') || 'sans-serif'}`;
  ctx.fillText('time (s)', padL + plotW / 2, padT + types.length * rowH + 20);
}

/** Transition probability heat map. */
export function drawTransition(cv, { T, colours, title = null }) {
  const n = T.types.length;
  // The matrix has to fit whatever scheme is active: five classes want a
  // generous cell, ten would run off the pane at the same size.
  const longest = T.types.reduce((m, s) => Math.max(m, s.length), 0);
  const padL = Math.min(190, 46 + longest * 5.6);
  const padT = (title ? 34 : 14) + Math.min(132, 34 + longest * 4.4);
  const padR = 20, padB = 24;
  const probe = setupCanvas(cv, 10);
  // Capped well below the available width: a five-class matrix blown up to the
  // full pane dwarfs the table beside it and pushes the group section off
  // screen, and the numbers are no easier to read at 78 px than at 62.
  const cell = Math.max(34, Math.min(62, (probe.w - padL - padR) / Math.max(n, 1)));
  const H = padT + n * cell + padB;
  const { ctx, w } = setupCanvas(cv, H);
  const ink = cssVar('--text-primary'), ink2 = cssVar('--text-secondary');
  const muted = cssVar('--text-muted'), border = cssVar('--border');
  if (title) {
    ctx.fillStyle = ink; ctx.font = `600 12px ${cssVar('--sans') || 'sans-serif'}`;
    ctx.textAlign = 'left'; ctx.textBaseline = 'alphabetic';
    ctx.fillText(title, padL, 17);
  }
  const RAMP = ['#cde2fb', '#9ec5f4', '#6da7ec', '#3987e5', '#256abf', '#184f95', '#0d366b'];
  const at = (f) => {
    const x = Math.min(0.9999, Math.max(0, f)) * (RAMP.length - 1);
    const i = Math.floor(x), fr = x - i;
    const p = (h) => [parseInt(h.slice(1, 3), 16), parseInt(h.slice(3, 5), 16), parseInt(h.slice(5, 7), 16)];
    const [r1, g1, b1] = p(RAMP[i]), [r2, g2, b2] = p(RAMP[Math.min(i + 1, RAMP.length - 1)]);
    return `rgb(${Math.round(r1 + (r2 - r1) * fr)},${Math.round(g1 + (g2 - g1) * fr)},${Math.round(b1 + (b2 - b1) * fr)})`;
  };
  for (let i = 0; i < n; i++) {
    for (let j = 0; j < n; j++) {
      const v = T.probs[i][j];
      ctx.fillStyle = v > 0 ? at(v) : cssVar('--surface-2');
      ctx.fillRect(padL + j * cell, padT + i * cell, cell - 2, cell - 2);
      if (v > 0) {
        ctx.fillStyle = v > 0.45 ? '#fff' : cssVar('--text-primary');
        ctx.font = `600 ${cell < 50 ? 10 : 12}px ${cssVar('--mono') || 'monospace'}`;
        ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
        ctx.fillText(v.toFixed(2), padL + j * cell + cell / 2 - 1, padT + i * cell + cell / 2 - 1);
        ctx.fillStyle = v > 0.45 ? 'rgba(255,255,255,.75)' : muted;
        if (cell < 44) { ctx.font = `0px ${cssVar('--mono')}`; } else ctx.font = `9px ${cssVar('--mono') || 'monospace'}`;
        if (cell >= 44) ctx.fillText(`n=${T.counts[i][j]}`, padL + j * cell + cell / 2 - 1, padT + i * cell + cell / 2 + 13);
      }
    }
    // Labels wear text ink and carry a swatch; a pale class name set in its own
    // colour is unreadable against the surface.
    ctx.fillStyle = cssVar(colours[T.types[i]]) || ink2;
    ctx.fillRect(padL - 9, padT + i * cell + cell / 2 - 4, 8, 8);
    ctx.fillStyle = ink2;
    ctx.font = `${cell < 50 ? 9 : 11}px ${cssVar('--sans') || 'sans-serif'}`;
    ctx.textAlign = 'right'; ctx.textBaseline = 'middle';
    ctx.fillText(T.types[i], padL - 14, padT + i * cell + cell / 2);
    ctx.save();
    ctx.fillStyle = cssVar(colours[T.types[i]]) || ink2;
    ctx.fillRect(padL + i * cell + cell / 2 - 4, padT - 14, 8, 8);
    ctx.fillStyle = ink2;
    ctx.translate(padL + i * cell + cell / 2 - 2, padT - 20);
    ctx.rotate(-Math.PI / 4);
    ctx.textAlign = 'left'; ctx.textBaseline = 'middle';
    ctx.fillText(T.types[i], 0, 0);
    ctx.restore();
  }
  ctx.fillStyle = muted; ctx.font = `10px ${cssVar('--sans') || 'sans-serif'}`;
  ctx.textAlign = 'left'; ctx.textBaseline = 'alphabetic';
  ctx.fillText('row = preceding event, column = next event · rows sum to 1', padL, H - 8);
}

/**
 * Classification above, traces below, one shared time axis.
 *
 * The point of putting them on one canvas rather than two is that a label is
 * only worth anything if you can see the burst it was derived from directly
 * beneath it. Each detected burst is marked on its own segment's trace, so a
 * misdetection is visible as a mark with no peak under it rather than as a
 * number in a table.
 */
export function drawTracesWithEvents(cv, {
  t, M, Mright = null, segNames, events = [], types, colours, perSeg = null,
  ranges = null, title = null, rowH = 44, laneH = 18, unit = '', marker = 'block',
  perSegL = null, perSegR = null, peakR = 2.4, yMode = 'own', traceAlpha = 0.8,
  network = null, edgeW = 0, unitShort = '', spanMode = 'extent',
}) {
  // The gutter has to hold the longest class name, which is 'Posterior
  // propagation (backward)' in the fine scheme and 'backward' in the coarse one.
  const longest = types.reduce((m, s) => Math.max(m, s.length), 0);
  // +34 for the tick-label column: the row names used to sit against the axis,
  // and numbers written there landed on top of them.
  const padL = Math.max(96, Math.min(240, 58 + longest * 5.5));
  const padR = 20, padT = title ? 28 : 12, padB = 42, gap = 16;
  const rowGeom = [];
  const mono = cssVar('--mono') || 'monospace';
  const nL = types.length, nS = M.length;
  /*
   * Lane heights, not one height for all of them.
   *
   * A lane carrying criterion codes needs room for two staggered rows of text
   * under its marks; the rest do not, and giving every lane that height would
   * push the traces down for nothing. So heights are per lane and positions
   * come from a running sum.
   */
  const coded = new Set(events.filter((e) => e.code).map((e) => e.type));
  const laneHs = types.map((ty) => laneH + (coded.has(ty) ? 11 : 0));
  const laneTop = [];
  let acc = 0;
  for (const h of laneHs) { laneTop.push(acc); acc += h; }
  const laneBlock = acc;
  const H = padT + laneBlock + gap + nS * rowH + padB;
  const { ctx, w } = setupCanvas(cv, H);
  const plotW = w - padL - padR;
  const t0 = t[0], t1 = t[t.length - 1];
  const X = (s) => padL + ((s - t0) / Math.max(t1 - t0, 1e-9)) * plotW;
  const sans = cssVar('--sans') || 'sans-serif';
  const ink = cssVar('--text-primary'), ink2 = cssVar('--text-secondary');
  const muted = cssVar('--text-muted'), grid = cssVar('--grid'), border = cssVar('--border');

  if (title) {
    ctx.fillStyle = ink; ctx.font = `600 12px ${sans}`;
    ctx.textAlign = 'left'; ctx.textBaseline = 'alphabetic';
    ctx.fillText(title, padL, 17);
  }

  const xt = niceTicks(t0, t1, 9);
  const yTop = padT, yBot = padT + laneBlock + gap + nS * rowH;
  ctx.strokeStyle = grid; ctx.lineWidth = 1; ctx.beginPath();
  for (const v of xt) { const x = Math.round(X(v)) + 0.5; ctx.moveTo(x, yTop); ctx.lineTo(x, yBot); }
  ctx.stroke();

  // ---- classification lanes ----
  types.forEach((ty, i) => {
    const y = padT + laneTop[i];
    const laneH = laneHs[i];                 // this lane's own height
    const col = cssVar(colours[ty]) || cssVar('--series-1');
    ctx.fillStyle = col;
    ctx.fillRect(padL - 9, y + laneH / 2 - 4, 8, 8);
    ctx.strokeStyle = shade(col, 0.72); ctx.lineWidth = 1;
    ctx.strokeRect(padL - 8.5, y + laneH / 2 - 3.5, 7, 7);
    ctx.fillStyle = ink2; ctx.font = `10px ${sans}`;
    ctx.textAlign = 'right'; ctx.textBaseline = 'middle';
    ctx.fillText(ty, padL - 14, y + laneH / 2);
    const surf = cssVar('--surface-1') || '#ffffff';
    const edge = shade(col, 0.72);
    /*
     * Right edge of the last criterion code drawn in this lane, so a code is
     * omitted rather than printed on top of its neighbour. Sorted by time so
     * "the last one drawn" is also "the one to the left", which is what makes
     * a single running edge enough to test against.
     */
    // One running edge per stagger row, so a code that will not fit beside its
    // neighbour can drop to the other row instead of being dropped entirely.
    const codeRight = [-Infinity, -Infinity];
    const lane = events.filter((e) => e.type === ty).sort((a, b) => a.t0 - b.t0);
    for (const e of lane) {
      const x = X(e.t0);
      const dur = (e.t1 ?? e.t0) - e.t0;
      if (dur > 0 && marker === 'dot') {
        /*
         * One circle per event, centred on its span, with a hairline behind it
         * showing the extent.
         *
         * A block's width is its duration, which makes a long event loud and a
         * short one nearly invisible even though each is one event. Once the
         * classification itself is trusted, the question is usually how many
         * happened and of which class, and equal-sized marks are the honest
         * encoding for that. The hairline keeps the duration available instead
         * of discarding it.
         */
        /*
         * A criterion code under the mark — u unilateral, l lag, a amplitude,
         * e extent — set by the caller only for the lane that carries one mark
         * per asymmetric event. The class lanes are left alone: the same
         * events appear there too, packed far more densely, and a code on each
         * would bury the lane it was meant to annotate.
         *
         * The circle moves up and shrinks to make room, so the code stays
         * inside the lane rather than reaching into the row above.
         */
        const code = e.code || null;
        const xb = X(e.t1), cy = y + (code ? 9 : laneH / 2);
        const asymHere = e.asym && e.asym.any;
        if (xb - x > 2) {
          ctx.strokeStyle = edge; ctx.lineWidth = 1;
          ctx.beginPath(); ctx.moveTo(x, cy + 0.5); ctx.lineTo(xb, cy + 0.5); ctx.stroke();
        }
        const r = code ? 5 : Math.max(3, Math.min(7, (laneH - 7) / 2));
        ctx.beginPath(); ctx.arc((x + xb) / 2, cy, r, 0, Math.PI * 2);
        /*
         * Filled means symmetric, hollow means asymmetric.
         *
         * Presence or absence of fill separates at a glance across a whole
         * lane, where the previous encoding — same fill, a slightly darker and
         * thicker outline — needed the two side by side to be read at all. The
         * ring keeps the CLASS colour rather than switching to the asymmetry
         * ink, so a hollow dot still says which class it is; losing that would
         * trade one readable property for another.
         */
        if (asymHere) {
          ctx.strokeStyle = col; ctx.lineWidth = 2;
        } else {
          ctx.fillStyle = col; ctx.fill();
          ctx.strokeStyle = edge; ctx.lineWidth = 1;
        }
        ctx.stroke(); ctx.lineWidth = 1;
        if (code) {
          ctx.font = `700 8px ${sans}`;
          ctx.textAlign = 'center'; ctx.textBaseline = 'top';
          const cx = (x + xb) / 2, tw = ctx.measureText(code).width;
          /*
           * Two staggered rows, taking whichever is free. Asymmetric events
           * arrive in bursts a second or two apart, so a single row of labels
           * loses most of a cluster to its first member — which is the worst
           * case, because a cluster is exactly where the reader wants to know
           * whether the criteria differ. The second row roughly doubles what
           * fits; a leader line ties each label to its own mark so the
           * alternation cannot be misread as two different things.
           */
          const row = cx - tw / 2 > codeRight[0] ? 0
            : cx - tw / 2 > codeRight[1] ? 1 : -1;
          if (row >= 0) {
            const ty2 = cy + r + 1 + row * 9;
            if (row === 1) {
              ctx.save();
              ctx.strokeStyle = col; ctx.globalAlpha = 0.45; ctx.lineWidth = 1;
              ctx.beginPath();
              ctx.moveTo(Math.round(cx) + 0.5, cy + r + 1);
              ctx.lineTo(Math.round(cx) + 0.5, ty2);
              ctx.stroke();
              ctx.restore();
            }
            ctx.fillStyle = col;
            ctx.fillText(code, cx, ty2);
            codeRight[row] = cx + tw / 2 + 2;
          }
        }
        continue;
      }
      if (dur <= 0) {
        // A POINT event — asymmetry has no duration and no extent, so drawing
        // it as a bar would invite it being read as lasting as long as the bar
        // is wide. A dot says "this happened at this moment" and nothing more.
        ctx.fillStyle = col;
        ctx.beginPath();
        ctx.arc(x, y + laneH / 2, Math.max(2.5, (laneH - 8) / 2), 0, Math.PI * 2);
        ctx.fill();
        ctx.strokeStyle = surf; ctx.lineWidth = 1; ctx.stroke();
        continue;
      }
      // Each event gets its own block with a gap, so they can be counted by
      // eye. Drawn flush, a run of adjacent events of one class merges into a
      // single long bar and the lane reads as one event, not six. The gap is
      // the 1.5 px taken off the width; the outline is a darker shade of the
      // fill rather than the background, so a pale class still has an edge.
      // Full opacity, because the class colours are the legend's exact values
      // and compositing them over the page would change what is on screen.
      const bw = Math.max(3, X(e.t1) - x - 1.5);
      ctx.fillStyle = col;
      ctx.fillRect(x, y + 3, bw, laneH - 7);
      // An event the CHAIN measure found asymmetric is outlined in the
      // asymmetry ink instead of its own shade, and carries a tick on its top
      // edge. The mark is on the event rather than in a lane of its own
      // because this asymmetry is a property OF the event — a separate lane
      // would say it was a separate occurrence.
      const asym = e.asym && e.asym.any;
      ctx.strokeStyle = asym ? (cssVar('--evc-asym') || edge) : edge;
      ctx.lineWidth = asym ? 1.5 : 1;
      ctx.strokeRect(x + 0.5, y + 3.5, bw - 1, laneH - 8);
      if (asym) {
        // A bar along the whole top edge, not a dot in the middle. At a
        // ten-minute span an event is a few pixels wide and a centred 3x3
        // tick is invisible — which is how a correct result came to look like
        // no result at all.
        ctx.fillStyle = cssVar('--evc-asym') || edge;
        ctx.fillRect(x, y + 1, bw, 3);
      }
      ctx.lineWidth = 1;
    }
  });
  ctx.strokeStyle = border; ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(padL, padT + laneBlock + gap / 2 - 0.5);
  ctx.lineTo(padL + plotW, padT + laneBlock + gap / 2 - 0.5);
  ctx.stroke();

  // ---- traces, one row per segment, each scaled to its own robust range ----
  const tracesTop = padT + laneBlock + gap;
  // Filled rings: a hollow mark would let the trace show through and read as a
  // smudge where peaks are dense.
  const pageBG = cssVar('--surface-1') || '#ffffff';
  /*
   * One scale for every row, in the signal's own units.
   *
   * Per-row scaling answers "what is the shape of this segment's activity";
   * a shared scale answers "how big is this segment's activity compared with
   * that one", which per-row scaling actively hides — a flat segment and a
   * strongly active one are drawn the same height. The two questions need
   * different plots, so this is a choice rather than a default.
   */
  let shared = null;
  if (yMode === 'shared') {
    let lo = Infinity, hi = -Infinity;
    for (let i = 0; i < nS; i++) {
      if (ranges && ranges[i]) { lo = Math.min(lo, ranges[i][0]); hi = Math.max(hi, ranges[i][1]); }
      else {
        for (const v of M[i]) { if (v < lo) lo = v; if (v > hi) hi = v; }
        if (Mright && Mright[i]) for (const v of Mright[i]) { if (v < lo) lo = v; if (v > hi) hi = v; }
      }
    }
    if (Number.isFinite(lo) && Number.isFinite(hi) && hi > lo) shared = [lo, hi];
  }
  for (let i = 0; i < nS; i++) {
    const x = M[i];
    const y0 = tracesTop + i * rowH;
    // Scale from the WHOLE trace when ranges are supplied, so panning a window
    // does not silently rescale each row and make a small burst look large.
    let lo, hi;
    if (shared) { [lo, hi] = shared; } else if (ranges && ranges[i]) { [lo, hi] = ranges[i]; } else {
      const sorted = Float64Array.from(x).sort();
      const q = (p) => sorted[Math.min(sorted.length - 1, Math.max(0, Math.round(p * (sorted.length - 1))))];
      lo = q(0.02); hi = q(0.995);
    }
    const span = Math.max(hi - lo, 1e-9);
    const Y = (v) => y0 + rowH - 2 - ((v - lo) / span) * (rowH - 4);

    ctx.fillStyle = ink2; ctx.font = `11px ${sans}`;
    ctx.textAlign = 'right'; ctx.textBaseline = 'middle';
    ctx.fillText(segNames[i], padL - 40, y0 + rowH / 2);
    /*
     * A SCALE BAR, because a trace with no scale cannot be read.
     *
     * With rows scaled to their own range the height of a peak means nothing
     * across rows, so each row states its own full span: the bar is the row,
     * and the number beside it is what the row is worth. On a shared scale one
     * bar does for all of them and is drawn once, below.
     */
    /*
     * On a SHARED scale every row spans the same range, so the row height IS
     * the scale and stating it once says everything a drawn bar would — and a
     * bar in this margin has nowhere to stand that does not land on a segment
     * name. On its own range each row needs its own figure, since the heights
     * mean nothing across rows.
     */
    /*
     * A READABLE Y AXIS: ticks with numbers, not just a stated span.
     *
     * Two per row — the bottom of the row and a round value above it — which
     * is as many as a 44 px row carries legibly, and enough to read
     * a peak off by eye. On a shared scale every row gets the same pair, so
     * the rows can be compared directly; on its own range each row is
     * labelled with its own, because nothing else would be true of it.
     */
    ctx.font = `9px ${mono}`;
    ctx.fillStyle = muted;
    ctx.textAlign = 'right';
    const niceStep = (x) => {
      const e = Math.pow(10, Math.floor(Math.log10(x)));
      const f = x / e;
      return (f >= 5 ? 5 : f >= 2 ? 2 : 1) * e;
    };
    const stepV = niceStep(span / 2);
    for (let k = 0; ; k++) {
      const v = Math.ceil(lo / stepV) * stepV + k * stepV;
      if (v > hi) break;
      const yy = Math.round(Y(v)) + 0.5;
      if (yy < y0 + 4 || yy > y0 + rowH - 1) continue;
      ctx.save();
      ctx.strokeStyle = muted; ctx.globalAlpha = 0.5; ctx.lineWidth = 1;
      ctx.beginPath(); ctx.moveTo(padL - 4, yy); ctx.lineTo(padL, yy); ctx.stroke();
      ctx.restore();
      ctx.fillText(fmtTick(v, stepV), padL - 6, yy);
      if (k >= 3) break;
    }

    const step = Math.max(1, Math.floor(x.length / (plotW * 2)));
    const line = (arr, col) => {
      ctx.save();
      /*
       * Both sides slightly translucent, not just one. Wherever they overlap
       * the blend shows that two lines are there; with one opaque line on top
       * the lower one simply disappears, and which one disappears would then
       * depend on an arbitrary drawing order rather than on the data.
       */
      ctx.globalAlpha = traceAlpha;
      ctx.strokeStyle = col; ctx.lineWidth = 1;
      ctx.beginPath();
      for (let j = 0; j < arr.length; j += step) {
        const px = X(t[j]), py = Math.max(y0, Math.min(y0 + rowH, Y(arr[j])));
        if (j === 0) ctx.moveTo(px, py); else ctx.lineTo(px, py);
      }
      ctx.stroke();
      ctx.restore();
    };
    /*
     * One colour per SIDE, both continuous. A dashed line reads as "less
     * certain" or "modelled", which the right side is not — it is the same
     * measurement on the other half of the animal — and at this density the
     * dashes also merge into a lighter-looking line, which made the right side
     * look weaker than it is. Both sides share the row's scale, so a genuine
     * left/right amplitude difference stays visible rather than being
     * normalised away.
     */
    const colL = cssVar('--trace-l') || '#cc3311';
    const colR = cssVar('--trace-r') || '#0077bb';
    // Kept for the edge pass below, which has to reach ACROSS rows and so
    // cannot run inside this loop.
    rowGeom[i] = { y0, rowH, Y, arrL: x, arrR: (Mright && Mright[i]) || null };
    line(x, colL);
    if (Mright && Mright[i]) line(Mright[i], colR);

    /*
     * A ring at every detected maximum, so what the detector found is visible
     * against the trace it found it in.
     *
     * Located by TIME, not by sample index: the window control slices the
     * trace arrays, and a peak's stored index refers to the whole recording,
     * so indexing directly would put every mark in the wrong place as soon as
     * anyone zoomed in.
     */
    if (peakR > 0) {
      const marks = (bursts, arr, col) => {
        if (!bursts || !arr) return;
        ctx.save();
        ctx.lineWidth = 1.25;
        for (const b of bursts) {
          const pt = b.peakT ?? b.on;
          if (!Number.isFinite(pt) || pt < t[0] || pt > t[t.length - 1]) continue;
          let loI = 0, hiI = t.length - 1;
          while (loI < hiI) {
            const mid = (loI + hiI) >> 1;
            if (t[mid] < pt) loI = mid + 1; else hiI = mid;
          }
          const v = arr[loI];
          if (!Number.isFinite(v)) continue;
          ctx.beginPath();
          ctx.arc(X(pt), Math.max(y0, Math.min(y0 + rowH, Y(v))), peakR, 0, Math.PI * 2);
          // A part-transparent centre: opaque enough to stop dense peaks
          // smudging into one another, clear enough that a ring sitting on top
          // of another still shows the one beneath.
          ctx.globalAlpha = 0.55; ctx.fillStyle = pageBG; ctx.fill();
          ctx.globalAlpha = 1; ctx.strokeStyle = col; ctx.stroke();
        }
        ctx.restore();
      };
      marks(perSegL && perSegL[i], x, colL);
      marks(perSegR && perSegR[i], Mright && Mright[i], colR);
    }

    // detected bursts on the segment they were detected in
    /*
     * The span bar under each peak, from one of TWO boundary rules.
     *
     * 'extent' is `peakBoundaries` — how wide the event is drawn and how long
     * the component lasts. 'measured' is `peakMetrics` — the 30% crossings
     * that the Duration figure on the Peak metrics tab is made of. They are
     * different rules on purpose and they disagree: on one RP3 recording the
     * extent ran 0.89x the measured duration under a global baseline and
     * 1.20x under a local one. Which to draw depends on whether the figure is
     * illustrating the components or the measurements, so it is a choice.
     *
     * A truncated peak has no measured offset — the next event arrived first
     * — so in 'measured' mode its bar is drawn faint. It runs to the trough
     * between the peaks, which is where the search gave up, and a bar at full
     * strength would present that as an offset that was found.
     */
    if (perSeg && perSeg[i]) {
      const base2 = cssVar('--series-2');
      for (const b of perSeg[i]) {
        let on = b.on, off = b.off ?? b.on, faint = false;
        if (spanMode === 'measured' && b.metrics) {
          on = b.metrics.onT; off = b.metrics.offT;
          faint = !!b.metrics.truncated;
        }
        if (!Number.isFinite(on) || !Number.isFinite(off)) continue;
        const bx = X(on), bw2 = Math.max(1.5, X(off) - bx);
        ctx.fillStyle = base2;
        ctx.globalAlpha = faint ? 0.18 : 0.5;
        ctx.fillRect(bx, y0 + rowH - 3, bw2, 2.5);
      }
      ctx.globalAlpha = 1;
    }
  }

  /*
   * The scale bar that used to stand here is gone. Every row now carries
   * labelled ticks in BOTH scaling modes, so a bar beside the first row was a
   * second answer to a question already answered — and with the ticks in
   * place it landed on that row's name.
   */

  ctx.strokeStyle = border;
  ctx.beginPath(); ctx.moveTo(padL + 0.5, yTop); ctx.lineTo(padL + 0.5, yBot); ctx.stroke();
  ctx.fillStyle = muted; ctx.font = `10px ${cssVar('--mono') || 'monospace'}`;
  ctx.textAlign = 'center'; ctx.textBaseline = 'top';
  for (const v of xt) ctx.fillText(fmt(v), X(v), yBot + 6);
  /*
   * The network's own edges, drawn over the traces.
   *
   * Last, so they sit above the traces and the peak rings: an edge is an
   * assertion the pipeline made ABOUT those peaks, and burying it under them
   * would make the thing being checked harder to see than the thing it is
   * checked against.
   *
   * Propagation carries an arrow because it has a direction — u fired, then v
   * did. Concurrent does not: it is the SAME instant within one frame, and an
   * arrow on it would invent an ordering the data does not contain. Symmetry
   * is left-to-right within one segment, which is not a direction either.
   */
  if (network && edgeW > 0 && network.edges && network.edges.length) {
    const idx = new Map();
    for (let i = 0; i < segNames.length; i++) idx.set(String(segNames[i]).toLowerCase(), i);
    const byId = new Map();
    for (const n of network.nodes || []) byId.set(n.id, n);
    const t0 = t[0], t1 = t[t.length - 1];
    // Value of a trace at a time, by search rather than by stored index: the
    // window control slices the arrays, so a node's original index would point
    // somewhere else entirely as soon as anyone zoomed in.
    const at = (arr, pt) => {
      if (!arr) return null;
      let lo = 0, hi = t.length - 1;
      while (lo < hi) { const m = (lo + hi) >> 1; if (t[m] < pt) lo = m + 1; else hi = m; }
      return Number.isFinite(arr[lo]) ? arr[lo] : null;
    };
    const ptOf = (n) => {
      const i = idx.get(String(n.seg).toLowerCase());
      const g = rowGeom[i];
      if (!g) return null;
      const v = at(n.side === 'r' ? g.arrR : g.arrL, n.t);
      if (v === null) return null;
      return { x: X(n.t), y: Math.max(g.y0, Math.min(g.y0 + g.rowH, g.Y(v))) };
    };
    const edgeInk = cssVar('--text-secondary') || '#444';
    ctx.save();
    ctx.strokeStyle = edgeInk; ctx.fillStyle = edgeInk;
    for (const e of network.edges) {
      const a = byId.get(e.u), b = byId.get(e.v);
      if (!a || !b) continue;
      // Both ends outside the window: nothing to draw. One end outside still
      // draws, so an edge leaving the view is visibly cut rather than missing.
      if ((a.t < t0 || a.t > t1) && (b.t < t0 || b.t > t1)) continue;
      const p1 = ptOf(a), p2 = ptOf(b);
      if (!p1 || !p2) continue;
      ctx.lineWidth = edgeW;
      ctx.globalAlpha = 0.55;
      ctx.setLineDash(e.type === 'propagation' ? []
        : e.type === 'concurrent' ? [4, 3] : [1.5, 2.5]);
      ctx.beginPath(); ctx.moveTo(p1.x, p1.y); ctx.lineTo(p2.x, p2.y); ctx.stroke();
      ctx.setLineDash([]);
      if (e.type === 'propagation') {
        const dx = p2.x - p1.x, dy = p2.y - p1.y;
        const len = Math.hypot(dx, dy);
        if (len > 6) {
          // Set back from the node so the head does not disappear inside the
          // peak ring it points at.
          const ux = dx / len, uy = dy / len;
          const hx = p2.x - ux * (peakR + 1.5), hy = p2.y - uy * (peakR + 1.5);
          const h = Math.max(3.5, edgeW * 2.6), wge = h * 0.52;
          ctx.globalAlpha = 0.8;
          ctx.beginPath();
          ctx.moveTo(hx, hy);
          ctx.lineTo(hx - ux * h + -uy * wge, hy - uy * h + ux * wge);
          ctx.lineTo(hx - ux * h - -uy * wge, hy - uy * h - ux * wge);
          ctx.closePath(); ctx.fill();
        }
      }
    }
    ctx.restore();
  }

  ctx.fillStyle = ink2; ctx.font = `11px ${sans}`;
  ctx.fillText('time (s)', padL + plotW / 2, yBot + 20);
  if (unit) {
    ctx.save();
    ctx.translate(14, tracesTop + (nS * rowH) / 2); ctx.rotate(-Math.PI / 2);
    ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    ctx.fillText(unit, 0, 0);
    ctx.restore();
  }
  // The x mapping, so the caller can turn a mouse position back into a time
  // for zooming and panning without re-deriving the layout.
  return { padL, plotW, t0, t1, yTop, yBot };
}

/**
 * Percent composition per recording, as 100% stacked bars.
 *
 * Colours come from whichever scheme is selected, so this figure, the lanes
 * above the traces and the transition matrix always agree.
 */
/**
 * Plain vertical bars over labelled categories — here, where along the chain
 * asymmetry occurs. Deliberately not a stacked or grouped chart: the question
 * it answers is "which segments", and anything richer invites reading a
 * breakdown into what is a count of occurrences.
 */
export function drawBars(cv, { labels, values, title = null, yLabel = null,
  colour = '--evc-asym', highlight = [] }) {
  const padL = 58, padT = title ? 34 : 14, padB = 44, padR = 18;
  const H = padT + 200 + padB;
  const { ctx, w } = setupCanvas(cv, H);
  const sans = cssVar('--sans') || 'sans-serif';
  const mono = cssVar('--mono') || 'monospace';
  const ink = cssVar('--text-primary'), ink2 = cssVar('--text-secondary');
  const muted = cssVar('--text-muted'), grid = cssVar('--grid'), border = cssVar('--border');
  const col = cssVar(colour) || cssVar('--series-1');
  const plotH = 200, plotW = w - padL - padR;
  const hi = Math.max(1, ...values);
  const Y = (v) => padT + plotH - (v / hi) * plotH;

  if (title) {
    ctx.fillStyle = ink; ctx.font = `600 12px ${sans}`;
    ctx.textAlign = 'left'; ctx.textBaseline = 'alphabetic';
    ctx.fillText(title, padL, 18);
  }
  // gridlines at whole counts when there are few, otherwise four steps
  const step = hi <= 5 ? 1 : Math.ceil(hi / 4);
  ctx.font = `10px ${mono}`; ctx.textAlign = 'right'; ctx.textBaseline = 'middle';
  for (let v = 0; v <= hi; v += step) {
    const y = Math.round(Y(v)) + 0.5;
    ctx.strokeStyle = grid; ctx.lineWidth = 1;
    ctx.beginPath(); ctx.moveTo(padL, y); ctx.lineTo(padL + plotW, y); ctx.stroke();
    ctx.fillStyle = muted; ctx.fillText(String(v), padL - 7, y);
  }
  const n = labels.length;
  const slot = plotW / Math.max(n, 1);
  const bw = Math.max(4, Math.min(42, slot - 8));
  labels.forEach((lab, i) => {
    const x = padL + i * slot + (slot - bw) / 2;
    const v = values[i] || 0;
    const y = Y(v);
    if (v > 0) {
      ctx.fillStyle = col; ctx.fillRect(x, y, bw, padT + plotH - y);
      ctx.strokeStyle = shade(col, 0.72); ctx.lineWidth = 1;
      ctx.strokeRect(x + 0.5, y + 0.5, bw - 1, padT + plotH - y - 1);
      ctx.fillStyle = ink2; ctx.font = `600 10px ${mono}`;
      ctx.textAlign = 'center'; ctx.textBaseline = 'bottom';
      ctx.fillText(String(v), x + bw / 2, y - 2);
    }
    // The segment names are the point of the figure, so they stay upright and
    // are never dropped; a rotated axis here would be harder to scan than the
    // bars themselves.
    ctx.fillStyle = highlight.includes(lab) ? ink : muted;
    ctx.font = `${highlight.includes(lab) ? '600 ' : ''}10px ${sans}`;
    ctx.textAlign = 'center'; ctx.textBaseline = 'top';
    ctx.fillText(lab, padL + i * slot + slot / 2, padT + plotH + 7);
  });
  ctx.strokeStyle = border; ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(padL, padT + plotH + 0.5); ctx.lineTo(padL + plotW, padT + plotH + 0.5);
  ctx.moveTo(padL + 0.5, padT); ctx.lineTo(padL + 0.5, padT + plotH);
  ctx.stroke();
  if (yLabel) {
    ctx.save(); ctx.translate(13, padT + plotH / 2); ctx.rotate(-Math.PI / 2);
    ctx.fillStyle = muted; ctx.font = `10px ${sans}`;
    ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    ctx.fillText(yLabel, 0, 0); ctx.restore();
  }
}

/**
 * Bars split into two stacked parts per category — here, how many events of
 * each class were symmetric and how many were not.
 *
 * Stacked rather than side by side because the two parts sum to something
 * meaningful (every event of that class is one or the other), so the full bar
 * height carries the class's total and the split carries the proportion. Side
 * by side would make the total something the reader has to add up, and the
 * total is the context that says whether a 100% asymmetric class is 30 events
 * or 1.
 *
 * The lower part takes the class's own colour; the upper part the same colour
 * lightened, so the pair reads as one class rather than two categories. Which
 * category sits in which part is the caller's choice, through the order it
 * passes `lower`/`upper` and the names it gives them.
 */
export function drawSplitBars(cv, { labels, lower, upper, colours = null,
  title = null, yLabel = null, lowerName = 'asymmetric', upperName = 'symmetric',
  lowerColour = '--evc-asym', asPercent = false, labelPart = 'lower' }) {
  const padL = 58, padT = title ? 34 : 14, padB = asPercent ? 92 : 78, padR = 18;
  const plotH = 200;
  const { ctx, w } = setupCanvas(cv, padT + plotH + padB);
  const sans = cssVar('--sans') || 'sans-serif';
  const mono = cssVar('--mono') || 'monospace';
  const ink = cssVar('--text-primary'), ink2 = cssVar('--text-secondary');
  const muted = cssVar('--text-muted'), grid = cssVar('--grid'), border = cssVar('--border');
  const surface = cssVar('--surface-1') || '#fff';
  const plotW = w - padL - padR;
  const hi = asPercent
    ? 100
    : Math.max(1, ...labels.map((_, i) => (lower[i] || 0) + (upper[i] || 0)));
  const Y = (v) => padT + plotH - (v / hi) * plotH;

  if (title) {
    ctx.fillStyle = ink; ctx.font = `600 12px ${sans}`;
    ctx.textAlign = 'left'; ctx.textBaseline = 'alphabetic';
    ctx.fillText(title, padL, 18);
  }
  const step = asPercent ? 25 : (hi <= 5 ? 1 : Math.ceil(hi / 4));
  ctx.font = `10px ${mono}`; ctx.textAlign = 'right'; ctx.textBaseline = 'middle';
  for (let v = 0; v <= hi; v += step) {
    const y = Math.round(Y(v)) + 0.5;
    ctx.strokeStyle = grid; ctx.lineWidth = 1;
    ctx.beginPath(); ctx.moveTo(padL, y); ctx.lineTo(padL + plotW, y); ctx.stroke();
    ctx.fillStyle = muted; ctx.fillText(asPercent ? `${v}%` : String(v), padL - 7, y);
  }
  const slot = plotW / Math.max(labels.length, 1);
  const bw = Math.max(6, Math.min(48, slot - 10));
  labels.forEach((lab, i) => {
    const x = padL + i * slot + (slot - bw) / 2;
    const nLo = lower[i] || 0, nUp = upper[i] || 0, tot = nLo + nUp;
    /*
     * In percent mode the bar always spans the axis, so what it shows is the
     * SPLIT and nothing else: a class of three events and a class of ninety
     * draw the same bar. The count moves out of the bar height and into an
     * `n=` under the label, because without the denominator a 100% bar invites
     * a conclusion the sample size does not support.
     */
    const lo = asPercent ? (tot ? (100 * nLo) / tot : 0) : nLo;
    const up = asPercent ? (tot ? 100 - (100 * nLo) / tot : 0) : nUp;
    const base = colours && colours[i] ? (cssVar(colours[i]) || colours[i]) : cssVar(lowerColour);
    const yTop = Y(lo + up), yMid = Y(lo), yBase = padT + plotH;
    if (up > 0) {                                  // symmetric part, lightened
      ctx.fillStyle = mix(base, surface, 0.62);
      ctx.fillRect(x, yTop, bw, yMid - yTop);
      ctx.strokeStyle = shade(base, 0.72); ctx.lineWidth = 1;
      ctx.strokeRect(x + 0.5, yTop + 0.5, bw - 1, yMid - yTop - 1);
    }
    if (lo > 0) {                                  // asymmetric part, full colour
      ctx.fillStyle = base;
      ctx.fillRect(x, yMid, bw, yBase - yMid);
      ctx.strokeStyle = shade(base, 0.72); ctx.lineWidth = 1;
      ctx.strokeRect(x + 0.5, yMid + 0.5, bw - 1, yBase - yMid - 1);
    }
    if (tot > 0) {
      ctx.fillStyle = ink2; ctx.font = `600 10px ${mono}`;
      ctx.textAlign = 'center'; ctx.textBaseline = 'bottom';
      /*
        * The figure is about one of the two parts, and which one is the
        * caller's business: with the bar normalised the two percentages are
        * complements, so printing the wrong one makes the reader subtract.
        */
      const up2 = labelPart === 'upper';
      ctx.fillText(asPercent ? `${Math.round(up2 ? up : lo)}%` : `${up2 ? nUp : nLo}/${tot}`,
        x + bw / 2, yTop - 2);
    }
    if (asPercent) {
      ctx.fillStyle = muted; ctx.font = `9px ${mono}`;
      ctx.textAlign = 'center'; ctx.textBaseline = 'top';
      ctx.fillText(`n=${tot}`, padL + i * slot + slot / 2, padT + plotH + 5);
    }
    // Class names are long; they are wrapped rather than rotated, because a
    // rotated axis is read a character at a time and these are the labels the
    // whole figure is about.
    ctx.fillStyle = muted; ctx.font = `10px ${sans}`;
    ctx.textAlign = 'center'; ctx.textBaseline = 'top';
    const words = String(lab).split(' ');
    const lines = []; let cur = '';
    for (const wd of words) {
      const t2 = cur ? `${cur} ${wd}` : wd;
      if (ctx.measureText(t2).width > slot - 4 && cur) { lines.push(cur); cur = wd; } else cur = t2;
    }
    if (cur) lines.push(cur);
    lines.slice(0, 4).forEach((ln, k) => {
      ctx.fillText(ln, padL + i * slot + slot / 2,
        padT + plotH + (asPercent ? 18 : 7) + k * 11);
    });
  });
  ctx.strokeStyle = border; ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(padL, padT + plotH + 0.5); ctx.lineTo(padL + plotW, padT + plotH + 0.5);
  ctx.moveTo(padL + 0.5, padT); ctx.lineTo(padL + 0.5, padT + plotH);
  ctx.stroke();
  if (yLabel) {
    ctx.save(); ctx.translate(13, padT + plotH / 2); ctx.rotate(-Math.PI / 2);
    ctx.fillStyle = muted; ctx.font = `10px ${sans}`;
    ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    ctx.fillText(yLabel, 0, 0); ctx.restore();
  }
  /*
   * The key explains a LIGHTNESS convention, not a colour: each bar is in its
   * own class colour, and what the two parts share is that the lower is the
   * full tone and the upper a lightened one. Drawing the key in any single
   * class colour would say the opposite — that asymmetric events are that
   * colour — so it uses a neutral grey pair.
   */
  const base0 = cssVar('--evc-none') || '#9a9a9a';
  let lx = padL;
  ctx.textAlign = 'left'; ctx.textBaseline = 'middle'; ctx.font = `10px ${sans}`;
  for (const [nm, fill] of [[`${lowerName} (full tone)`, base0],
    [`${upperName} (muted)`, mix(base0, surface, 0.62)]]) {
    ctx.fillStyle = fill; ctx.fillRect(lx, padT + plotH + padB - 20, 9, 9);
    ctx.strokeStyle = shade(base0, 0.72); ctx.lineWidth = 1;
    ctx.strokeRect(lx + 0.5, padT + plotH + padB - 19.5, 8, 8);
    ctx.fillStyle = ink2;
    ctx.fillText(nm, lx + 13, padT + plotH + padB - 15);
    lx += 16 + ctx.measureText(nm).width + 14;
  }
}

/**
 * Grouped bars: a cluster per category, one bar per series.
 *
 * Used for the asymmetry criteria broken down by event class. The criteria are
 * drawn in INK at four lightnesses rather than in four hues, for two reasons:
 * every hue in the palette already means a class, so a fifth set of hues beside
 * them would invite the reader to match criteria to classes by colour; and the
 * criteria are an ordered-by-nothing set of four, which lightness separates
 * reliably under every colour-vision deficiency while four more hues would not.
 */
export function drawGroupedBars(cv, { labels, series, title = null, yLabel = null,
  asPercent = false }) {
  const padL = 58, padT = title ? 34 : 14, padB = 86, padR = 18;
  const plotH = 210;
  const { ctx, w } = setupCanvas(cv, padT + plotH + padB);
  const sans = cssVar('--sans') || 'sans-serif';
  const mono = cssVar('--mono') || 'monospace';
  const ink = cssVar('--text-primary'), ink2 = cssVar('--text-secondary');
  const muted = cssVar('--text-muted'), grid = cssVar('--grid'), border = cssVar('--border');
  const plotW = w - padL - padR;
  let hi = 1;
  for (const se of series) for (const v of se.values) if (v > hi) hi = v;
  const Y = (v) => padT + plotH - (v / hi) * plotH;

  if (title) {
    ctx.fillStyle = ink; ctx.font = `600 12px ${sans}`;
    ctx.textAlign = 'left'; ctx.textBaseline = 'alphabetic';
    ctx.fillText(title, padL, 18);
  }
  const step = hi <= 5 ? 1 : Math.ceil(hi / 4);
  ctx.font = `10px ${mono}`; ctx.textAlign = 'right'; ctx.textBaseline = 'middle';
  for (let v = 0; v <= hi; v += step) {
    const y = Math.round(Y(v)) + 0.5;
    ctx.strokeStyle = grid; ctx.lineWidth = 1;
    ctx.beginPath(); ctx.moveTo(padL, y); ctx.lineTo(padL + plotW, y); ctx.stroke();
    ctx.fillStyle = muted; ctx.fillText(asPercent ? `${v}%` : String(v), padL - 7, y);
  }
  const slot = plotW / Math.max(labels.length, 1);
  const inner = Math.min(slot - 12, 160);
  const bw = Math.max(3, inner / series.length - 2);
  labels.forEach((lab, i) => {
    const x0 = padL + i * slot + (slot - inner) / 2;
    series.forEach((se, k) => {
      const v = se.values[i] || 0;
      if (v <= 0) return;
      const x = x0 + k * (inner / series.length);
      const y = Y(v);
      ctx.fillStyle = se.colour;
      ctx.fillRect(x, y, bw, padT + plotH - y);
      ctx.strokeStyle = shade(se.colour, 0.72); ctx.lineWidth = 1;
      ctx.strokeRect(x + 0.5, y + 0.5, bw - 1, padT + plotH - y - 1);
      if (bw >= 14) {
        ctx.fillStyle = ink2; ctx.font = `600 9px ${mono}`;
        ctx.textAlign = 'center'; ctx.textBaseline = 'bottom';
        ctx.fillText(asPercent ? `${v}` : String(v), x + bw / 2, y - 2);
      }
    });
    ctx.fillStyle = muted; ctx.font = `10px ${sans}`;
    ctx.textAlign = 'center'; ctx.textBaseline = 'top';
    const words = String(lab).split(' ');
    const lines = []; let cur = '';
    for (const wd of words) {
      const t2 = cur ? `${cur} ${wd}` : wd;
      if (ctx.measureText(t2).width > slot - 4 && cur) { lines.push(cur); cur = wd; } else cur = t2;
    }
    if (cur) lines.push(cur);
    lines.slice(0, 4).forEach((ln, m) => {
      ctx.fillText(ln, padL + i * slot + slot / 2, padT + plotH + 7 + m * 11);
    });
  });
  ctx.strokeStyle = border; ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(padL, padT + plotH + 0.5); ctx.lineTo(padL + plotW, padT + plotH + 0.5);
  ctx.moveTo(padL + 0.5, padT); ctx.lineTo(padL + 0.5, padT + plotH);
  ctx.stroke();
  if (yLabel) {
    ctx.save(); ctx.translate(13, padT + plotH / 2); ctx.rotate(-Math.PI / 2);
    ctx.fillStyle = muted; ctx.font = `10px ${sans}`;
    ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    ctx.fillText(yLabel, 0, 0); ctx.restore();
  }
  let lx = padL;
  ctx.textAlign = 'left'; ctx.textBaseline = 'middle'; ctx.font = `10px ${sans}`;
  for (const se of series) {
    ctx.fillStyle = se.colour; ctx.fillRect(lx, padT + plotH + padB - 20, 9, 9);
    ctx.strokeStyle = shade(se.colour, 0.72); ctx.lineWidth = 1;
    ctx.strokeRect(lx + 0.5, padT + plotH + padB - 19.5, 8, 8);
    ctx.fillStyle = ink2; ctx.fillText(se.name, lx + 13, padT + plotH + padB - 15);
    lx += 16 + ctx.measureText(se.name).width + 14;
  }
}

/**
 * Colours for the asymmetry criteria, light theme and dark.
 *
 * A single-hue purple ramp, not four separate hues. Every hue in the class
 * palette already means a class, so four more beside them would invite reading
 * criteria as classes by colour; a ramp reads as one family, which is what the
 * criteria are. A step was added between the first two when the `weak`
 * criterion joined `unilateral`: those two are the pair most often read
 * against each other, so they sit adjacent in the ramp. Purple because it is the one region of the wheel the class
 * palette does not occupy — its nearest neighbour is the blue-violet full-burst
 * indigo, far enough not to be mistaken for it.
 *
 * Both sets pass the CVD and normal-vision separation checks (worst pair
 * delta-E 15.6 light, 16.3 dark). The palest step sits near 2:1 against the
 * page, which a ramp always will at one end; the outlines and in-segment
 * labels on these bars are the relief that makes it readable.
 */
export function criterionColours() {
  const dark = lum(cssVar('--surface-1') || '#fff') < 0.3;
  return dark
    ? ['#f5ecf8', '#dcc6e6', '#cbaedb', '#9e63ba', '#6f2f8a']
    : ['#40004b', '#5d1a69', '#762a83', '#9970ab', '#c2a5cf'];
}

/**
 * Bars normalised to 100%, each split into stacked shares.
 *
 * For the asymmetry criteria by class: the bar is the criteria MET within that
 * class, divided among the criteria. It is NOT a share of events — the tests
 * are independent and one event can meet several, so the count of criteria met
 * is what sums to the whole. The caption says so and the per-class event count is
 * printed under each bar, because a 100% bar strips away the denominator and
 * a class with three firings would otherwise look like one with ninety.
 */
export function drawStacked100(cv, { labels, series, totals = null, title = null,
  yLabel = 'share of criteria met (%)' }) {
  const padL = 58, padT = title ? 34 : 14, padB = 96, padR = 18;
  const plotH = 220;
  const { ctx, w } = setupCanvas(cv, padT + plotH + padB);
  const sans = cssVar('--sans') || 'sans-serif';
  const mono = cssVar('--mono') || 'monospace';
  const ink = cssVar('--text-primary'), ink2 = cssVar('--text-secondary');
  const muted = cssVar('--text-muted'), grid = cssVar('--grid'), border = cssVar('--border');
  const plotW = w - padL - padR;
  const Y = (v) => padT + plotH - (v / 100) * plotH;

  if (title) {
    ctx.fillStyle = ink; ctx.font = `600 12px ${sans}`;
    ctx.textAlign = 'left'; ctx.textBaseline = 'alphabetic';
    ctx.fillText(title, padL, 18);
  }
  ctx.font = `10px ${mono}`; ctx.textAlign = 'right'; ctx.textBaseline = 'middle';
  for (let v = 0; v <= 100; v += 25) {
    const y = Math.round(Y(v)) + 0.5;
    ctx.strokeStyle = grid; ctx.lineWidth = 1;
    ctx.beginPath(); ctx.moveTo(padL, y); ctx.lineTo(padL + plotW, y); ctx.stroke();
    ctx.fillStyle = muted; ctx.fillText(`${v}%`, padL - 7, y);
  }
  const slot = plotW / Math.max(labels.length, 1);
  const bw = Math.max(10, Math.min(62, slot - 14));
  labels.forEach((lab, i) => {
    const x = padL + i * slot + (slot - bw) / 2;
    const vals = series.map((se) => se.values[i] || 0);
    const sum = vals.reduce((a2, b2) => a2 + b2, 0);
    if (sum > 0) {
      let acc = 0;
      vals.forEach((v, k) => {
        if (v <= 0) return;
        const pct = (100 * v) / sum;
        const y1 = Y(acc), y0 = Y(acc + pct);
        const hgt = Math.max(1, y1 - y0);
        ctx.fillStyle = series[k].colour;
        ctx.fillRect(x, y0, bw, hgt);
        ctx.strokeStyle = shade(series[k].colour, 0.72); ctx.lineWidth = 1;
        ctx.strokeRect(x + 0.5, y0 + 0.5, bw - 1, hgt - 1);
        if (hgt > 14 && bw > 26) {
          ctx.font = `600 10px ${mono}`;
          ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
          /*
           * The label contrasts against its OWN segment, so the ink is fixed
           * rather than taken from the theme: in dark mode the surface colour
           * is near-black, and using it would put black text on the dark end
           * of the ramp.
           */
          const onLight = lum(series[k].colour) > 0.179;
          ctx.lineWidth = 3; ctx.strokeStyle = series[k].colour; ctx.lineJoin = 'round';
          ctx.strokeText(pct.toFixed(0), x + bw / 2, y0 + hgt / 2);
          ctx.fillStyle = onLight ? '#141414' : '#f7f7f7';
          ctx.fillText(pct.toFixed(0), x + bw / 2, y0 + hgt / 2);
        }
        acc += pct;
      });
    }
    // the denominator a 100% bar would otherwise hide
    if (totals) {
      ctx.fillStyle = muted; ctx.font = `9px ${mono}`;
      ctx.textAlign = 'center'; ctx.textBaseline = 'top';
      ctx.fillText(`n=${totals[i]}`, padL + i * slot + slot / 2, padT + plotH + 5);
    }
    ctx.fillStyle = muted; ctx.font = `10px ${sans}`;
    ctx.textAlign = 'center'; ctx.textBaseline = 'top';
    const words = String(lab).split(' ');
    const lines = []; let cur = '';
    for (const wd of words) {
      const t2 = cur ? `${cur} ${wd}` : wd;
      if (ctx.measureText(t2).width > slot - 4 && cur) { lines.push(cur); cur = wd; } else cur = t2;
    }
    if (cur) lines.push(cur);
    lines.slice(0, 4).forEach((ln, m) => {
      ctx.fillText(ln, padL + i * slot + slot / 2, padT + plotH + (totals ? 18 : 7) + m * 11);
    });
  });
  ctx.strokeStyle = border; ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(padL, padT + plotH + 0.5); ctx.lineTo(padL + plotW, padT + plotH + 0.5);
  ctx.moveTo(padL + 0.5, padT); ctx.lineTo(padL + 0.5, padT + plotH);
  ctx.stroke();
  if (yLabel) {
    ctx.save(); ctx.translate(13, padT + plotH / 2); ctx.rotate(-Math.PI / 2);
    ctx.fillStyle = muted; ctx.font = `10px ${sans}`;
    ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    ctx.fillText(yLabel, 0, 0); ctx.restore();
  }
  let lx = padL;
  ctx.textAlign = 'left'; ctx.textBaseline = 'middle'; ctx.font = `10px ${sans}`;
  for (const se of series) {
    ctx.fillStyle = se.colour; ctx.fillRect(lx, padT + plotH + padB - 20, 9, 9);
    ctx.strokeStyle = shade(se.colour, 0.72); ctx.lineWidth = 1;
    ctx.strokeRect(lx + 0.5, padT + plotH + padB - 19.5, 8, 8);
    ctx.fillStyle = ink2; ctx.fillText(se.name, lx + 13, padT + plotH + padB - 15);
    lx += 16 + ctx.measureText(se.name).width + 14;
  }
}

export function drawComposition(cv, { rows, types, colours, title = null, barW = 56,
  yLabel = 'percent of events (%)', labelMode = 'auto' }) {
  const padL = 62, padT = title ? 34 : 14, padB = 76, legW = 404, gapR = 18;
  const H = padT + 300 + padB;
  const { ctx, w } = setupCanvas(cv, H);
  const sans = cssVar('--sans') || 'sans-serif';
  const ink = cssVar('--text-primary'), ink2 = cssVar('--text-secondary');
  const muted = cssVar('--text-muted'), grid = cssVar('--grid'), border = cssVar('--border');
  // The panel colour, not a guessed white: the texture separators and the gaps
  // between stacked fills are drawn in it, so getting it wrong paints white
  // hatching across every bar in dark mode.
  const surface = cssVar('--surface-1') || '#ffffff';

  // Recording names share nearly all of their text, and a full rotated filename
  // runs off the canvas. Keep only what distinguishes them: split on separators,
  // drop every token that appears in all of the names, and take the first one
  // left. Trimming a common prefix by character count instead would cut mid
  // token and turn `Oct_2_n1_…` into `1_L3_Results_n`.
  const names = rows.map((r) => r.name);
  const tok = (s) => s.replace(/\.csv$/i, '').split(/[_\-.()\s]+/).filter(Boolean);
  /*
   * Common tokens are worked out from the RECORDINGS only.
   *
   * A pooled row's label ("all 8 recordings") shares no token with the
   * filenames, so including it leaves no token common to every row, nothing
   * gets stripped, and every bar falls back to its first token — which for a
   * set of files from one preparation is the same word on every bar. The
   * distinguishing part is exactly what would be lost.
   */
  const fileNames = rows.filter((r) => !r.group).map((r) => r.name);
  let common = new Set();
  if (fileNames.length > 1) {
    const sets = fileNames.map((s) => new Set(tok(s)));
    common = new Set([...sets[0]].filter((x) => sets.every((st) => st.has(x))));
  }
  const shortName = (s) => {
    /*
     * 'full' keeps the row's own label. Shortening exists to tell several
     * similar filenames apart; a pooled bar has nothing to be told apart from,
     * and reducing "all 8 recordings" to its first token gives a bar labelled
     * "all".
     */
    // The pooled row is never shortened: it has nothing to be told apart from.
    if (labelMode === 'full' || /^all \d+ recordings$/.test(s)) {
      const t = s.replace(/\.csv$/i, '');
      return t.length > 26 ? `${t.slice(0, 25)}\u2026` : t;
    }
    const rest = tok(s).filter((x) => !common.has(x));
    if (!rest.length) return s.replace(/\.csv$/i, '');
    const lab = rest[0];
    return lab.length > 16 ? lab.slice(0, 15) + '…' : lab;
  };
  const plotH = 300;
  const plotR = w - legW - gapR;
  const Y = (pct) => padT + plotH - (pct / 100) * plotH;

  if (title) {
    ctx.fillStyle = ink; ctx.font = `600 12px ${sans}`;
    ctx.textAlign = 'left'; ctx.textBaseline = 'alphabetic';
    ctx.fillText(title, padL, 20);
  }

  // y axis
  ctx.strokeStyle = grid; ctx.lineWidth = 1; ctx.beginPath();
  for (let v = 0; v <= 100; v += 20) { const y = Math.round(Y(v)) + 0.5; ctx.moveTo(padL, y); ctx.lineTo(plotR, y); }
  ctx.stroke();
  ctx.fillStyle = muted; ctx.font = `10px ${cssVar('--mono') || 'monospace'}`;
  ctx.textAlign = 'right'; ctx.textBaseline = 'middle';
  for (let v = 0; v <= 100; v += 20) ctx.fillText(String(v), padL - 8, Y(v));
  ctx.save();
  ctx.translate(16, padT + plotH / 2); ctx.rotate(-Math.PI / 2);
  ctx.fillStyle = ink2; ctx.font = `11px ${sans}`;
  ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
  ctx.fillText(yLabel, 0, 0);
  ctx.restore();

  const n = rows.length;
  const avail = plotR - padL - 16;
  const bw = Math.min(barW, Math.max(16, avail / Math.max(n, 1) - 14));
  /*
   * Spacing is capped, not stretched to fill. Spreading n bars across the full
   * width regardless of n put two recordings at opposite edges of the canvas
   * with an empty middle, which reads as a missing category rather than as two
   * bars. Bars stay grouped from the left and the figure simply uses less
   * width when there are few of them.
   */
  const step = n > 1 ? Math.min((avail - bw) / (n - 1), bw + 34) : 0;
  /*
   * A pooled bar is set apart by a gap and a rule, not just by its label.
   * Drawn flush with the others it reads as one more recording, and a reader
   * counting bars would get n+1 preparations — the error the gap exists to
   * prevent.
   */
  const groupFrom = rows.findIndex((r) => r.group);
  const GROUP_GAP = 26;
  const X = (i) => padL + 12 + i * step
    + (groupFrom >= 0 && i >= groupFrom ? GROUP_GAP : 0);

  if (groupFrom > 0) {
    const gx = Math.round(X(groupFrom) - GROUP_GAP / 2 - (step - bw) / 2) + 0.5;
    ctx.save();
    ctx.strokeStyle = border; ctx.lineWidth = 1; ctx.setLineDash([3, 3]);
    ctx.beginPath(); ctx.moveTo(gx, padT); ctx.lineTo(gx, padT + plotH); ctx.stroke();
    ctx.restore();
  }

  rows.forEach((r, i) => {
    const x = X(i);
    let acc = 0;
    for (const ty of types) {
      const pct = r.pct[ty] || 0;
      if (pct <= 0) continue;
      const y1 = Y(acc), y0 = Y(acc + pct);
      const hgt = Math.max(1, y1 - y0 - 2);           // 2px surface gap between fills
      // A literal colour is as valid as a variable name here: the asymmetry
      // criteria have no CSS variables of their own.
      const col = cssVar(colours[ty]) || colours[ty] || cssVar('--series-1');
      ctx.fillStyle = col;
      ctx.fillRect(x, y0, bw, hgt);
      // Outline in a darker shade of the fill, not in the background: the
      // 2px gap above already separates the bands, and a background-coloured
      // edge leaves a pale class (the yellow) with no boundary at all.
      ctx.strokeStyle = shade(col, 0.72); ctx.lineWidth = 1;
      ctx.strokeRect(x + 0.5, y0 + 0.5, bw - 1, hgt - 1);
      if (hgt > 15 && bw > 28) {                       // selective direct labels
        // Label ink follows the fill's luminance. Fixed light text was fine
        // while every class was mid-to-dark, and became unreadable the moment
        // the palette gained a yellow.
        ctx.font = `600 10px ${cssVar('--mono') || 'monospace'}`;
        ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
        const lx2 = x + bw / 2, ly2 = y0 + hgt / 2, s2 = pct.toFixed(0);
        // 0.179 is where white and black ink have equal WCAG contrast against
        // the fill, so it is the crossover rather than a guess.
        const onLight = lum(col) > 0.179;
        ctx.lineWidth = 3; ctx.strokeStyle = col; ctx.lineJoin = 'round';
        ctx.strokeText(s2, lx2, ly2);
        ctx.fillStyle = onLight ? '#1f1f1f' : surface;
        ctx.fillText(s2, lx2, ly2);
      }
      acc += pct;
    }
    ctx.fillStyle = ink2; ctx.font = `600 11px ${sans}`;
    ctx.textAlign = 'center'; ctx.textBaseline = 'top';
    ctx.fillText(shortName(r.name), x + bw / 2, padT + plotH + 20);
    ctx.fillStyle = muted; ctx.font = `9px ${cssVar('--mono') || 'monospace'}`;
    const nTxt = r.nText || `n=${r.n}`;
    /*
     * A count label wider than its bar is centred until it would cross the y
     * axis, then anchored to it. Centring regardless put "112 events · 174
     * criteria met" half a centimetre to the left of the axis line, reading
     * as a stray note rather than as the bar's own caption.
     */
    const nW = ctx.measureText(nTxt).width;
    if (nW > bw + 8 && x + bw / 2 - nW / 2 < padL + 2) {
      ctx.textAlign = 'left';
      ctx.fillText(nTxt, padL + 2, padT + plotH + 5);
      ctx.textAlign = 'center';
    } else {
      ctx.fillText(nTxt, x + bw / 2, padT + plotH + 5);
    }
  });

  ctx.strokeStyle = border; ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(padL, Math.round(Y(0)) + 0.5); ctx.lineTo(plotR, Math.round(Y(0)) + 0.5);
  ctx.moveTo(padL + 0.5, padT); ctx.lineTo(padL + 0.5, padT + plotH);
  ctx.stroke();

  // legend — two columns once there are more than six classes, in the order
  // the scheme declares, which is the order the lab's own legend uses
  const lx = plotR + gapR, sw = 15, lh = 21;
  const twoCol = types.length > 6;
  const colW = twoCol ? legW / 2 : legW;
  const half = twoCol ? Math.ceil(types.length / 2) : types.length;
  types.forEach((ty, i) => {
    const cx = lx + (i < half ? 0 : colW);
    const cy = padT + 4 + (i % half) * lh;
    ctx.fillStyle = cssVar(colours[ty]) || colours[ty] || cssVar('--series-1');
    ctx.fillRect(cx, cy, sw, sw);
    ctx.strokeStyle = border; ctx.lineWidth = 1;
    ctx.strokeRect(cx + 0.5, cy + 0.5, sw - 1, sw - 1);
    ctx.fillStyle = ink2; ctx.font = `10px ${sans}`;
    ctx.textAlign = 'left'; ctx.textBaseline = 'middle';
    ctx.fillText(ty, cx + sw + 7, cy + sw / 2);
  });
}

/**
 * Difference kymograph: lesioned minus intact, diverging about zero.
 *
 * Diverging because the sign is the point — a lesion that delays a burst and
 * one that advances it are opposite findings, and a single-hue ramp would draw
 * them the same. Grey at zero, so "no change" reads as absence rather than as
 * the bottom of a scale.
 */
const CT_DIVERGE_NEG = ['#1d5aa6', '#3987e5', '#8cbcf0', '#cfdcea'];
const CT_DIVERGE_POS = ['#d9d4cc', '#f5a37c', '#eb6834', '#a8410f'];
export function drawDiffKymo(cv, { D, segNames, title = null, unit = 'mV', rowH = 18 }) {
  const padL = 70, padR = 96, padT = title ? 30 : 12, padB = 38;
  const n = D.rows.length;
  const H = padT + n * rowH + padB;
  const { ctx, w } = setupCanvas(cv, H);
  const plotW = w - padL - padR;
  const sans = cssVar('--sans') || 'sans-serif';
  const ink = cssVar('--text-primary'), ink2 = cssVar('--text-secondary');
  const muted = cssVar('--text-muted'), border = cssVar('--border');
  const surface = cssVar('--surface-1') || '#fff';
  const lim = Math.max(D.max, 1e-9);

  if (title) {
    ctx.fillStyle = ink; ctx.font = `600 12px ${sans}`;
    ctx.textAlign = 'left'; ctx.textBaseline = 'alphabetic';
    ctx.fillText(title, padL, 18);
  }
  const col = (v) => {
    const f = Math.max(-1, Math.min(1, v / lim));
    if (Math.abs(f) < 0.02) return surface;
    const ramp = f < 0 ? CT_DIVERGE_NEG : CT_DIVERGE_POS;
    const k = Math.min(ramp.length - 1, Math.floor(Math.abs(f) * ramp.length));
    return f < 0 ? ramp[ramp.length - 1 - k] : ramp[k];
  };
  const len = D.rows[0].length;
  const step = Math.max(1, Math.floor(len / plotW));
  for (let i = 0; i < n; i++) {
    const y = padT + i * rowH;
    for (let j = 0; j < len; j += step) {
      const x = padL + (j / len) * plotW;
      ctx.fillStyle = col(D.rows[i][j]);
      ctx.fillRect(x, y, Math.max(1, (step / len) * plotW + 1), rowH - 1);
    }
    ctx.fillStyle = ink2; ctx.font = `10px ${sans}`;
    ctx.textAlign = 'right'; ctx.textBaseline = 'middle';
    ctx.fillText(segNames[i], padL - 8, y + rowH / 2);
  }
  ctx.strokeStyle = border; ctx.lineWidth = 1;
  ctx.strokeRect(padL + 0.5, padT + 0.5, plotW - 1, n * rowH - 1);

  const t1 = D.t[D.t.length - 1];
  ctx.fillStyle = muted; ctx.font = `10px ${cssVar('--mono') || 'monospace'}`;
  ctx.textAlign = 'center'; ctx.textBaseline = 'top';
  for (const v of niceTicks(0, t1, 8)) {
    ctx.fillText(fmt(v), padL + (v / t1) * plotW, padT + n * rowH + 6);
  }
  ctx.fillStyle = ink2; ctx.font = `11px ${sans}`;
  ctx.fillText('time (s)', padL + plotW / 2, padT + n * rowH + 20);

  // scale bar
  const bx = padL + plotW + 16, bw = 13, bh = n * rowH;
  const all = [...CT_DIVERGE_NEG, surface, ...CT_DIVERGE_POS];
  for (let i = 0; i < all.length; i++) {
    ctx.fillStyle = all[i];
    ctx.fillRect(bx, padT + (i / all.length) * bh, bw, bh / all.length + 1);
  }
  ctx.strokeStyle = border; ctx.strokeRect(bx + 0.5, padT + 0.5, bw - 1, bh - 1);
  ctx.fillStyle = muted; ctx.font = `9px ${cssVar('--mono') || 'monospace'}`;
  ctx.textAlign = 'left'; ctx.textBaseline = 'middle';
  ctx.fillText(`+${lim.toFixed(1)}`, bx + bw + 5, padT + 6);
  ctx.fillText('0', bx + bw + 5, padT + bh / 2);
  ctx.fillText(`−${lim.toFixed(1)}`, bx + bw + 5, padT + bh - 6);
  ctx.fillText(unit, bx + bw + 5, padT + bh + 12);
}

/**
 * Intact and lesioned on the same axes, one row per segment.
 *
 * The diff kymograph says where and how much; this says what the change looks
 * like. Both are drawn against a single shared scale per row — computed over
 * both traces — so a burst that shrank looks smaller rather than being
 * rescaled back to the same height.
 */
export function drawBeforeAfter(cv, {
  t, rows, title = null, unit = '', rowH = 46, label = 'lesioned',
  sharedScale = true,
}) {
  const padL = 72, padR = 118, padT = title ? 30 : 12, padB = 40;
  const n = rows.length;
  const H = padT + n * rowH + padB;
  const { ctx, w } = setupCanvas(cv, H);
  const plotW = w - padL - padR;
  const sans = cssVar('--sans') || 'sans-serif';
  const ink = cssVar('--text-primary'), ink2 = cssVar('--text-secondary');
  const muted = cssVar('--text-muted'), grid = cssVar('--grid'), border = cssVar('--border');
  const t0 = t[0], t1 = t[t.length - 1];
  const X = (s) => padL + ((s - t0) / Math.max(t1 - t0, 1e-9)) * plotW;

  if (title) {
    ctx.fillStyle = ink; ctx.font = `600 12px ${sans}`;
    ctx.textAlign = 'left'; ctx.textBaseline = 'alphabetic';
    ctx.fillText(title, padL, 18);
  }
  const xt = niceTicks(t0, t1, 9);
  ctx.strokeStyle = grid; ctx.lineWidth = 1; ctx.beginPath();
  for (const v of xt) { const x = Math.round(X(v)) + 0.5; ctx.moveTo(x, padT); ctx.lineTo(x, padT + n * rowH); }
  ctx.stroke();

  const step = Math.max(1, Math.floor(rows[0].before.length / (plotW * 2)));

  // One range for every row by default. Per-row scaling makes each segment fill
  // its band, which hides the amplitude gradient along the chain — the posterior
  // segments look as strong as the anterior ones when they are not.
  const rangeOf = (list) => {
    let lo = Infinity, hi = -Infinity;
    for (const arr of list) {
      for (let j = 0; j < arr.length; j += step) {
        if (arr[j] < lo) lo = arr[j];
        if (arr[j] > hi) hi = arr[j];
      }
    }
    return [lo, hi];
  };
  let gLo = 0, gHi = 1;
  if (sharedScale) {
    const all = [];
    for (const r of rows) { all.push(r.before); all.push(r.after); }
    [gLo, gHi] = rangeOf(all);
  }

  rows.forEach((r, i) => {
    const y0 = padT + i * rowH;
    const [lo, hi] = sharedScale ? [gLo, gHi] : rangeOf([r.before, r.after]);
    const span = Math.max(hi - lo, 1e-9);
    const Y = (v) => y0 + rowH - 4 - ((v - lo) / span) * (rowH - 9);

    const line = (arr, colour, dashed, width) => {
      ctx.save();
      ctx.strokeStyle = colour; ctx.lineWidth = width;
      if (dashed) ctx.setLineDash([4, 3]);
      ctx.beginPath();
      for (let j = 0; j < arr.length; j += step) {
        const px = X(t[j]), py = Y(arr[j]);
        if (j === 0) ctx.moveTo(px, py); else ctx.lineTo(px, py);
      }
      ctx.stroke(); ctx.restore();
    };
    line(r.before, muted, true, 1);
    line(r.after, cssVar('--series-2'), false, 1.4);

    ctx.fillStyle = ink2; ctx.font = `11px ${sans}`;
    ctx.textAlign = 'right'; ctx.textBaseline = 'middle';
    ctx.fillText(r.seg, padL - 10, y0 + rowH / 2);
    // With one shared range the number only needs printing once.
    if (!sharedScale || i === 0) {
      ctx.fillStyle = muted; ctx.font = `9px ${cssVar('--mono') || 'monospace'}`;
      ctx.fillText(fmt(hi), padL - 10, y0 + 9);
    }
    if (sharedScale && i === rows.length - 1) {
      ctx.fillStyle = muted; ctx.font = `9px ${cssVar('--mono') || 'monospace'}`;
      ctx.fillText(fmt(lo), padL - 10, y0 + rowH - 7);
    }
    ctx.strokeStyle = border; ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(padL, y0 + rowH - 0.5); ctx.lineTo(padL + plotW, y0 + rowH - 0.5);
    ctx.stroke();
  });

  ctx.fillStyle = muted; ctx.font = `10px ${cssVar('--mono') || 'monospace'}`;
  ctx.textAlign = 'center'; ctx.textBaseline = 'top';
  for (const v of xt) ctx.fillText(fmt(v), X(v), padT + n * rowH + 6);
  ctx.fillStyle = ink2; ctx.font = `11px ${sans}`;
  ctx.fillText('time (s)', padL + plotW / 2, padT + n * rowH + 20);

  // legend
  const lx = padL + plotW + 14;
  ctx.textAlign = 'left'; ctx.textBaseline = 'middle';
  ctx.save(); ctx.strokeStyle = muted; ctx.setLineDash([4, 3]); ctx.lineWidth = 1;
  ctx.beginPath(); ctx.moveTo(lx, padT + 10); ctx.lineTo(lx + 22, padT + 10); ctx.stroke(); ctx.restore();
  ctx.fillStyle = ink2; ctx.font = `10px ${sans}`;
  ctx.fillText('intact', lx + 28, padT + 10);
  ctx.strokeStyle = cssVar('--series-2'); ctx.lineWidth = 1.4;
  ctx.beginPath(); ctx.moveTo(lx, padT + 26); ctx.lineTo(lx + 22, padT + 26); ctx.stroke();
  ctx.fillText(label, lx + 28, padT + 26);
  if (unit) {
    ctx.fillStyle = muted; ctx.font = `9px ${sans}`;
    ctx.fillText(unit, lx, padT + 46);
  }
}

/**
 * Distribution comparison: a box per group, with the points behind it.
 *
 * The points are drawn because a box plot of eight values and a box plot of
 * eight hundred look identical, and the difference is the whole question when
 * one group is a common class and the other is rare. Jitter is deterministic
 * (a hash of the index), so the same data draws the same picture every time
 * and a figure does not change between the screen and the exported sheet.
 *
 * Whiskers are the 1.5 IQR rule with outliers drawn individually, which is
 * Tukey's definition and the one a reader will assume.
 */
export function drawDistributions(cv, { panels, title = null, groupColours = null,
  pointSize = 1.5, cols: colsIn = 0 }) {
  /*
   * Three across suits a wide screen; an export to a portrait page wants two,
   * because a panel comparing two groups has nothing to put in the extra
   * width — the x axis stretches and the boxes drift apart until the figure
   * reads as a wide sheet of mostly blank panel. The caller says which.
   */
  const cols = Math.max(1, Math.min(panels.length, colsIn || 3));
  const rows = Math.ceil(panels.length / cols);
  const padT = title ? 48 : 20;        // room for the figure title AND a panel label
  const cellH = 190, gapY = 46;
  const { ctx, w } = setupCanvas(cv, padT + rows * cellH + (rows - 1) * gapY + 34);
  const sans = cssVar('--sans') || 'sans-serif';
  const mono = cssVar('--mono') || 'monospace';
  const ink = cssVar('--text-primary'), muted = cssVar('--text-muted');
  const grid = cssVar('--grid'), border = cssVar('--border');
  const surface = cssVar('--surface-1') || '#fff';
  const cellW = (w - 24) / cols;

  if (title) {
    ctx.fillStyle = ink; ctx.font = `600 12px ${sans}`;
    ctx.textAlign = 'left'; ctx.textBaseline = 'alphabetic';
    ctx.fillText(title, 12, 20);
  }

  const q = (a, p) => {
    if (!a.length) return NaN;
    const pos = (p / 100) * (a.length - 1);
    const lo = Math.floor(pos), hi = Math.ceil(pos);
    return lo === hi ? a[lo] : a[lo] + (a[hi] - a[lo]) * (pos - lo);
  };

  panels.forEach((pn, pi) => {
    const cx0 = 12 + (pi % cols) * cellW;
    const cy0 = padT + Math.floor(pi / cols) * (cellH + gapY);
    const padL = 46, padB = 40, padR = 10;
    const plotW = cellW - padL - padR, plotH = cellH - padB;

    const groups = pn.groups.map((g) => ({
      ...g, v: g.values.filter(Number.isFinite).slice().sort((a, b) => a - b),
    }));
    const all = groups.flatMap((g) => g.v);
    if (!all.length) {
      ctx.fillStyle = muted; ctx.font = `11px ${sans}`;
      ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
      ctx.fillText('no data', cx0 + padL + plotW / 2, cy0 + plotH / 2);
      return;
    }
    let lo = Math.min(...all), hi = Math.max(...all);
    /*
     * A spread that is negligible against the values themselves is not a
     * spread: identical measurements differ in the last bits of a double, and
     * scaling an axis to that gives five ticks reading 2.200000 and a plot
     * that looks broken. Treated as a flat axis, the same as exact equality.
     */
    const scale = Math.max(Math.abs(lo), Math.abs(hi), 1);
    if (hi - lo <= scale * 1e-9) {
      const halfSpan = Math.max(scale * 0.05, 1e-6);
      hi = lo + halfSpan; lo -= halfSpan;
    }
    const pad = (hi - lo) * 0.06; lo -= pad; hi += pad;
    /*
     * A set limit wins over the fitted one, including when it CLIPS the data:
     * a fixed axis is usually set to make two exports comparable, and silently
     * widening it back to fit an outlier would defeat that. Clipped points are
     * counted and reported on the panel rather than disappearing, because a
     * reader cannot otherwise tell a tight axis from a missing observation.
     */
    let clipped = 0;
    if (Number.isFinite(pn.yMin)) lo = pn.yMin;
    if (Number.isFinite(pn.yMax)) hi = pn.yMax;
    if (hi <= lo) { hi = lo + 1; }
    if (Number.isFinite(pn.yMin) || Number.isFinite(pn.yMax)) {
      clipped = all.filter((v) => v < lo || v > hi).length;
    }
    const Y = (v) => cy0 + plotH - ((v - lo) / (hi - lo)) * plotH;

    for (let k = 0; k <= 4; k++) {
      const y = Math.round(cy0 + plotH - (k / 4) * plotH) + 0.5;
      ctx.strokeStyle = grid; ctx.lineWidth = 1;
      ctx.beginPath(); ctx.moveTo(cx0 + padL, y); ctx.lineTo(cx0 + padL + plotW, y); ctx.stroke();
      ctx.fillStyle = muted; ctx.font = `9px ${mono}`;
      ctx.textAlign = 'right'; ctx.textBaseline = 'middle';
      ctx.fillText(fmtTick(lo + (k / 4) * (hi - lo), (hi - lo) / 4), cx0 + padL - 6, y);
    }

    const slot = plotW / groups.length;
    const cxs = [];
    /*
     * With a paired layer the jittered cloud is the SAME numbers again.
     *
     * In the per-recording view `groups[].values` and `pairs` hold one figure
     * per recording — the same figures. Drawing both put every recording on
     * the panel twice, once jittered and once at the group centre, so eight
     * recordings showed as sixteen marks under a label reading n=8. The box
     * and the paired points carry it between them; the cloud is dropped.
     */
    const cloud = !(pn.pairs && pn.pairs.length);
    groups.forEach((g, gi) => {
      const col = (groupColours && groupColours[gi]) || cssVar('--series-1');
      const cxc = cx0 + padL + gi * slot + slot / 2;
      const bw = Math.min(34, slot * 0.42);

      const q1 = q(g.v, 25), med = q(g.v, 50), q3 = q(g.v, 75);
      const iqr = q3 - q1;
      const loW = Math.min(...g.v.filter((x) => x >= q1 - 1.5 * iqr));
      const hiW = Math.max(...g.v.filter((x) => x <= q3 + 1.5 * iqr));

      // points first, so the box reads on top of them
      ctx.fillStyle = mix(col, surface, 0.45);
      for (let i = 0; i < g.v.length; i++) {
        /*
         * Deterministic jitter, so the same data draws the same figure on the
         * screen and in the export. It has to be a properly MIXED hash: a bare
         * multiply-and-mod walks the offset by a constant step per point and
         * lays the cloud out in diagonal stripes that look like structure in
         * the data. Two xorshift-multiply rounds break that up.
         */
        let h = Math.imul(i + 1, 2654435761) >>> 0;
        h ^= h >>> 15; h = Math.imul(h, 2246822507) >>> 0;
        h ^= h >>> 13; h = Math.imul(h, 3266489909) >>> 0;
        const x = cxc + ((h >>> 8) / 0xffffff - 0.5) * bw * 1.5;
        if (g.v[i] < lo || g.v[i] > hi) continue;      // outside a set axis
        if (!cloud) continue;
        ctx.beginPath(); ctx.arc(x, Y(g.v[i]), pointSize, 0, Math.PI * 2); ctx.fill();
      }
      /*
       * Box and whiskers clamped to the plot rectangle. With a set axis the
       * summary can reach past it, and a whisker drawn to its true position
       * leaves the frame and runs over the panel above — which reads as a
       * drawing fault rather than as data out of range. The "N outside axis"
       * note is what reports the overflow; the ink stays inside.
       *
       * Clamped rather than clipped: a canvas clip path has no counterpart in
       * the vector recorder, so a figure that relied on one would export
       * differently from how it draws on screen.
       */
      const Yc = (v) => Math.max(cy0, Math.min(cy0 + plotH, Y(v)));
      ctx.strokeStyle = col; ctx.lineWidth = 1.25;
      ctx.beginPath();
      ctx.moveTo(cxc, Yc(hiW)); ctx.lineTo(cxc, Yc(q3));
      ctx.moveTo(cxc, Yc(q1)); ctx.lineTo(cxc, Yc(loW));
      ctx.moveTo(cxc - bw / 3, Yc(hiW)); ctx.lineTo(cxc + bw / 3, Yc(hiW));
      ctx.moveTo(cxc - bw / 3, Yc(loW)); ctx.lineTo(cxc + bw / 3, Yc(loW));
      ctx.stroke();
      ctx.fillStyle = mix(col, surface, 0.78);
      ctx.fillRect(cxc - bw / 2, Yc(q3), bw, Math.max(1, Yc(q1) - Yc(q3)));
      ctx.strokeRect(cxc - bw / 2 + 0.5, Yc(q3) + 0.5, bw - 1, Math.max(1, Yc(q1) - Yc(q3)) - 1);
      ctx.strokeStyle = col; ctx.lineWidth = 2;
      ctx.beginPath(); ctx.moveTo(cxc - bw / 2, Yc(med)); ctx.lineTo(cxc + bw / 2, Yc(med)); ctx.stroke();

      ctx.fillStyle = muted; ctx.font = `9px ${mono}`;
      ctx.textAlign = 'center'; ctx.textBaseline = 'top';
      ctx.fillText(`n=${g.v.length}`, cxc, cy0 + plotH + 5);
      cxs[gi] = cxc;
      ctx.font = `10px ${sans}`;
      ctx.fillText(g.name.length > 14 ? `${g.name.slice(0, 13)}…` : g.name,
        cxc, cy0 + plotH + 17);
    });

    /*
     * Paired lines: one per subject that appears in BOTH groups, joining its
     * two values. With the same recordings on either side the comparison is
     * within-subject, and the lines are what shows it — two box plots can sit
     * at the same height while every single animal moved the same way, and
     * only the lines reveal that. Drawn under the markers and in a muted ink
     * so they read as context rather than as data of their own.
     */
    if (pn.pairs && pn.pairs.length && cxs.length === groups.length) {
      ctx.strokeStyle = mix(muted, surface, 0.45); ctx.lineWidth = 1;
      for (const pr of pn.pairs) {
        let started = false;
        ctx.beginPath();
        for (let gi = 0; gi < groups.length; gi++) {
          const v = pr[gi];
          // Off-axis breaks the line, as it removes the point: a line drawn to
          // a clamped position would assert a value the subject does not have.
          if (!Number.isFinite(v) || v < lo || v > hi) { started = false; continue; }
          if (started) ctx.lineTo(cxs[gi], Y(v)); else ctx.moveTo(cxs[gi], Y(v));
          started = true;
        }
        ctx.stroke();
      }
      // the paired points themselves, on top of their lines
      for (const pr of pn.pairs) {
        for (let gi = 0; gi < groups.length; gi++) {
          const v = pr[gi];
          if (!Number.isFinite(v) || v < lo || v > hi) continue;
          ctx.fillStyle = (groupColours && groupColours[gi]) || cssVar('--series-1');
          ctx.beginPath(); ctx.arc(cxs[gi], Y(v), pointSize + 1, 0, Math.PI * 2); ctx.fill();
        }
      }
    }

    ctx.strokeStyle = border; ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(cx0 + padL, cy0 + plotH + 0.5); ctx.lineTo(cx0 + padL + plotW, cy0 + plotH + 0.5);
    ctx.moveTo(cx0 + padL + 0.5, cy0); ctx.lineTo(cx0 + padL + 0.5, cy0 + plotH);
    ctx.stroke();
    ctx.fillStyle = ink; ctx.font = `600 10px ${sans}`;
    ctx.textAlign = 'left'; ctx.textBaseline = 'alphabetic';
    ctx.fillText(pn.label, cx0 + padL, cy0 - 4);
    if (clipped) {
      ctx.fillStyle = cssVar('--warn') || '#b45309';
      ctx.font = `9px ${sans}`; ctx.textAlign = 'right';
      ctx.fillText(`${clipped} outside axis`, cx0 + padL + plotW, cy0 - 4);
    }
  });
}

/**
 * Axis tick text, with enough decimals to tell the ticks APART.
 *
 * Precision has to come from the step between ticks, not from the magnitude of
 * the value. A panel spanning 2.198 to 2.203 formatted by magnitude prints
 * "2.20" five times down the axis, which looks like a broken plot and hides a
 * real difference; the step is what says how many decimals carry information.
 */
function fmtTick(v, step) {
  if (!Number.isFinite(step) || step <= 0) return String(v);
  // Capped at 4: beyond that the label is wider than the gutter, and a genuine
  // range needing five decimals wants different units, not smaller type.
  const d = Math.min(4, Math.max(0, Math.ceil(-Math.log10(step)) + 1));
  const txt = v.toFixed(d);
  // Trailing zeros past the point are noise once the step is coarse.
  return d > 0 && Math.abs(v) >= 1000 ? v.toFixed(0) : txt;
}

/**
 * Categorical colours for recordings.
 *
 * Deliberately a different set from the class palette: in the by-segment
 * panels a dot's colour identifies which animal it came from, and reusing the
 * class hues there would invite reading a blue dot as a forward propagation.
 * Tol's bright qualitative set, which stays separable under the common forms
 * of colour vision deficiency.
 */
export const REC_COLOURS = [
  '#4477aa', '#ee6677', '#228833', '#ccbb44', '#66ccee',
  '#aa3377', '#777777', '#ee8866', '#44bb99', '#bbccee',
];

/**
 * One metric per panel, segments across x, one dot per recording.
 *
 * This is the shape that answers "how does this property vary along the body",
 * which the A-vs-B sheet cannot: there the segment is a filter, here it is the
 * axis. Each small dot is one recording's median for that segment, so a single
 * animal can be followed across the body, and the large mark is the median of
 * those medians — the recording, not the peak, being the unit throughout.
 */
export function drawSegmentPanels(cv, { panels, segs, dividerAfter = -1,
  recNames = [], title = null, cols = 3 }) {
  const nP = panels.length;
  const rows = Math.ceil(nP / cols);
  const padT = title ? 44 : 20;
  const cellH = 200, gapY = 52;
  /*
   * Recording names shortened against each other, then the key laid out over
   * as many rows as it needs.
   *
   * It used to stop at the first name that would not fit and silently drop the
   * rest — on eight recordings that showed four, so half the colours in the
   * figure had no key at all. A legend that explains some of the marks is
   * worse than none, because nothing says which ones are missing.
   */
  const shortRec = (() => {
    if (recNames.length < 2) return recNames.slice();
    let pre = String(recNames[0]);
    for (const nm of recNames) {
      let k = 0;
      while (k < pre.length && k < nm.length && pre[k] === nm[k]) k++;
      pre = pre.slice(0, k);
    }
    // Cut back to a separator so the stub starts at a token, not mid-word.
    const cut = Math.max(pre.lastIndexOf('_'), pre.lastIndexOf('-'), pre.lastIndexOf(' '));
    const n0 = cut >= 4 ? cut + 1 : 0;
    return recNames.map((nm) => {
      const t = String(nm).slice(n0).replace(/\.(csv|txt|tsv)$/i, '');
      return t.length > 22 ? `${t.slice(0, 21)}\u2026` : (t || String(nm));
    });
  })();
  // Measured on a scratch context, because the real one does not exist until
  // the height below is known, and the height depends on this.
  const keyRows = (() => {
    if (!recNames.length) return 0;
    const probe = document.createElement('canvas').getContext('2d');
    probe.font = `10px ${cssVar('--sans') || 'sans-serif'}`;
    const avail = (cv.clientWidth || 900) - 24;
    let lx = 0, r = 1;
    for (const label of shortRec) {
      const wdt = probe.measureText(label).width + 28;
      if (lx + wdt > avail && lx > 0) { r++; lx = 0; }
      lx += wdt;
    }
    if (lx + probe.measureText('group median').width + 30 > avail) r++;
    return r;
  })();
  const keyH = recNames.length ? 16 + keyRows * 15 : 0;
  const { ctx, w } = setupCanvas(cv, padT + rows * cellH + (rows - 1) * gapY + 40 + keyH);
  const sans = cssVar('--sans') || 'sans-serif';
  const mono = cssVar('--mono') || 'monospace';
  const ink = cssVar('--text-primary'), ink2 = cssVar('--text-secondary');
  const muted = cssVar('--text-muted'), grid = cssVar('--grid'), border = cssVar('--border');
  const cellW = (w - 24) / cols;

  if (title) {
    ctx.fillStyle = ink; ctx.font = `600 12px ${sans}`;
    ctx.textAlign = 'left'; ctx.textBaseline = 'alphabetic';
    ctx.fillText(title, 12, 20);
  }

  panels.forEach((pn, pi) => {
    const cx0 = 12 + (pi % cols) * cellW;
    const cy0 = padT + Math.floor(pi / cols) * (cellH + gapY);
    const padL = 54, padB = 46, padR = 12;
    const plotW = cellW - padL - padR, plotH = cellH - padB;

    const all = [...pn.perRec.flat(), ...pn.group].filter(Number.isFinite);
    if (!all.length) {
      ctx.fillStyle = muted; ctx.font = `11px ${sans}`;
      ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
      ctx.fillText('no data', cx0 + padL + plotW / 2, cy0 + plotH / 2);
      return;
    }
    let lo = Math.min(...all), hi = Math.max(...all);
    const scale = Math.max(Math.abs(lo), Math.abs(hi), 1);
    if (hi - lo <= scale * 1e-9) { const h2 = Math.max(scale * 0.05, 1e-6); hi = lo + h2; lo -= h2; }
    const pad = (hi - lo) * 0.08; lo -= pad; hi += pad;
    // A metric that cannot be negative gets an axis that does not pretend it
    // can: a rate or a duration starting below zero reads as a measurement
    // error rather than as padding.
    if (pn.nonNegative && lo < 0) lo = 0;
    let clipped = 0;
    if (Number.isFinite(pn.yMin)) lo = pn.yMin;
    if (Number.isFinite(pn.yMax)) hi = pn.yMax;
    if (hi <= lo) hi = lo + 1;
    if (Number.isFinite(pn.yMin) || Number.isFinite(pn.yMax)) {
      clipped = all.filter((v) => v < lo || v > hi).length;
    }
    const Y = (v) => cy0 + plotH - ((v - lo) / (hi - lo)) * plotH;

    for (let k = 0; k <= 4; k++) {
      const y = Math.round(cy0 + plotH - (k / 4) * plotH) + 0.5;
      ctx.strokeStyle = grid; ctx.lineWidth = 1;
      ctx.beginPath(); ctx.moveTo(cx0 + padL, y); ctx.lineTo(cx0 + padL + plotW, y); ctx.stroke();
      ctx.fillStyle = muted; ctx.font = `9px ${mono}`;
      ctx.textAlign = 'right'; ctx.textBaseline = 'middle';
      ctx.fillText(fmtTick(lo + (k / 4) * (hi - lo), (hi - lo) / 4), cx0 + padL - 6, y);
    }

    const slot = plotW / Math.max(segs.length, 1);
    const cxOf = (i) => cx0 + padL + i * slot + slot / 2;

    /*
     * The thorax/abdomen boundary, drawn between the two segments rather than
     * on one of them. Taken from the segment names present, so a recording
     * that imaged only abdomen gets no line instead of a line at the edge
     * implying a thorax that was never recorded.
     */
    if (dividerAfter >= 0 && dividerAfter < segs.length - 1) {
      const dx = Math.round(cx0 + padL + (dividerAfter + 1) * slot) + 0.5;
      ctx.save();
      ctx.strokeStyle = cssVar('--evc-bwd-full') || '#ee7733';
      ctx.lineWidth = 1.5; ctx.setLineDash([5, 4]);
      ctx.beginPath(); ctx.moveTo(dx, cy0); ctx.lineTo(dx, cy0 + plotH); ctx.stroke();
      ctx.restore();
    }

    // per-recording dots, jittered so equal values do not hide one another
    pn.perRec.forEach((vals, ri) => {
      const col = REC_COLOURS[ri % REC_COLOURS.length];
      ctx.fillStyle = col;
      vals.forEach((v, si) => {
        if (!Number.isFinite(v) || v < lo || v > hi) return;
        const n2 = Math.max(1, pn.perRec.length);
        const off = ((ri + 0.5) / n2 - 0.5) * Math.min(slot * 0.62, 26);
        ctx.beginPath(); ctx.arc(cxOf(si) + off, Y(v), 3, 0, Math.PI * 2); ctx.fill();
      });
    });

    // the group median, large, on top
    ctx.fillStyle = ink;
    pn.group.forEach((v, si) => {
      if (!Number.isFinite(v) || v < lo || v > hi) return;
      ctx.beginPath(); ctx.arc(cxOf(si), Y(v), 6, 0, Math.PI * 2); ctx.fill();
    });

    ctx.strokeStyle = border; ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(cx0 + padL, cy0 + plotH + 0.5); ctx.lineTo(cx0 + padL + plotW, cy0 + plotH + 0.5);
    ctx.moveTo(cx0 + padL + 0.5, cy0); ctx.lineTo(cx0 + padL + 0.5, cy0 + plotH);
    ctx.stroke();

    ctx.fillStyle = muted; ctx.font = `10px ${sans}`;
    ctx.textAlign = 'center'; ctx.textBaseline = 'top';
    segs.forEach((sg, si) => ctx.fillText(String(sg).toUpperCase(), cxOf(si), cy0 + plotH + 6));

    ctx.fillStyle = ink; ctx.font = `600 10px ${sans}`;
    ctx.textAlign = 'left'; ctx.textBaseline = 'alphabetic';
    ctx.fillText(pn.label, cx0 + padL, cy0 - 5);
    if (clipped) {
      ctx.fillStyle = cssVar('--warn') || '#b45309';
      ctx.font = `9px ${sans}`; ctx.textAlign = 'right';
      ctx.fillText(`${clipped} outside axis`, cx0 + padL + plotW, cy0 - 5);
    }
    if (pn.unit) {
      ctx.save();
      ctx.translate(cx0 + 14, cy0 + plotH / 2); ctx.rotate(-Math.PI / 2);
      ctx.fillStyle = muted; ctx.font = `10px ${sans}`;
      ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
      ctx.fillText(pn.unit, 0, 0); ctx.restore();
    }
  });

  if (recNames.length) {
    let ky = padT + rows * cellH + (rows - 1) * gapY + 14;
    let lx = 12;
    ctx.textAlign = 'left'; ctx.textBaseline = 'middle'; ctx.font = `10px ${sans}`;
    shortRec.forEach((label, i) => {
      const wdt = ctx.measureText(label).width;
      if (lx + wdt + 28 > w - 12 && lx > 12) { lx = 12; ky += 15; }
      ctx.fillStyle = REC_COLOURS[i % REC_COLOURS.length];
      ctx.beginPath(); ctx.arc(lx + 4, ky, 3.5, 0, Math.PI * 2); ctx.fill();
      ctx.fillStyle = ink2; ctx.fillText(label, lx + 12, ky);
      lx += 12 + wdt + 16;
    });
    if (lx + ctx.measureText('group median').width + 30 > w - 12 && lx > 12) {
      lx = 12; ky += 15;
    }
    /*
     * The swatch is DRAWN, not typed. A bullet character is outside WinAnsi,
     * so the PDF exporter has no glyph for it and the legend read "? group
     * median" on every exported sheet — a key that explains the figure is the
     * last place to discover a missing glyph.
     */
    ctx.fillStyle = ink;
    ctx.beginPath(); ctx.arc(lx + 6, ky, 4.5, 0, Math.PI * 2); ctx.fill();
    ctx.fillStyle = muted;
    ctx.fillText('group median', lx + 14, ky);
  }
}

/**
 * A generated methods section, laid out as text on a canvas.
 *
 * Drawn through the ordinary canvas API rather than written into the PDF as
 * string operators, so the export recorder picks it up like any figure and the
 * result is REAL TEXT in the PDF — selectable, searchable and editable in a
 * drawing program. A picture of a methods section would be useless to anyone
 * who had to correct a number in it.
 *
 * `blocks` is a list of {kind, ...}: 'h' a heading, 'p' a paragraph, 'kv' a
 * two-column parameter table, 'note' a boxed caution. Measured once to find
 * the height, then drawn; the measuring pass has to use the same context the
 * drawing pass will, because text metrics differ between the screen canvas and
 * the recorder.
 */
export function drawMethods(cv, { blocks, title = 'Methods', width = 0 }) {
  const probe = setupCanvas(cv, 10);
  const sans = cssVar('--sans') || 'system-ui, sans-serif';
  const mono = cssVar('--mono') || 'monospace';
  const W = width || probe.w;
  const padX = 28, padT = 26;
  const colW = 150;                       // the key column of a parameter table
  const bodyW = W - padX * 2;

  // Wrap a string to a width under a given font, returning the lines.
  const wrap = (ctx, text, font, maxW) => {
    ctx.font = font;
    const words = String(text).split(/\s+/).filter(Boolean);
    const lines = [];
    let cur = '';
    for (const w2 of words) {
      const next = cur ? `${cur} ${w2}` : w2;
      if (ctx.measureText(next).width <= maxW || !cur) cur = next;
      else { lines.push(cur); cur = w2; }
    }
    if (cur) lines.push(cur);
    return lines;
  };

  /*
   * One routine for measuring and for drawing, with `draw` deciding whether
   * anything is painted. Two routines would be two chances for the height to
   * disagree with the content, and a methods page that runs off its own sheet
   * is the exact failure this is meant to avoid.
   */
  const run = (ctx, draw) => {
    const ink = cssVar('--text-primary') || '#111';
    const muted = cssVar('--text-muted') || '#666';
    const rule = cssVar('--border') || '#ddd';
    let y = padT;
    if (title) {
      if (draw) {
        ctx.fillStyle = ink; ctx.font = `700 15px ${sans}`;
        ctx.textAlign = 'left'; ctx.textBaseline = 'top';
        ctx.fillText(title, padX, y);
      }
      y += 24;
    }
    for (const b of blocks) {
      if (b.kind === 'h') {
        y += 8;
        if (draw) {
          ctx.fillStyle = ink; ctx.font = `700 11.5px ${sans}`;
          ctx.textAlign = 'left'; ctx.textBaseline = 'top';
          ctx.fillText(b.text, padX, y);
        }
        y += 17;
      } else if (b.kind === 'p' || b.kind === 'note') {
        const font = `${b.kind === 'note' ? 'italic ' : ''}11px ${sans}`;
        const inset = b.kind === 'note' ? 10 : 0;
        const lines = wrap(ctx, b.text, font, bodyW - inset);
        if (draw) {
          if (b.kind === 'note') {
            ctx.fillStyle = cssVar('--warn') || '#a60';
            ctx.fillRect(padX, y - 2, 2.5, lines.length * 15 + 2);
          }
          ctx.fillStyle = b.kind === 'note' ? (cssVar('--warn') || '#a60') : ink;
          ctx.font = font; ctx.textAlign = 'left'; ctx.textBaseline = 'top';
          lines.forEach((ln, i) => ctx.fillText(ln, padX + inset, y + i * 15));
        }
        y += lines.length * 15 + 7;
      } else if (b.kind === 'kv') {
        for (const [k, v] of b.rows) {
          const lines = wrap(ctx, v, `11px ${sans}`, bodyW - colW - 10);
          if (draw) {
            ctx.strokeStyle = rule; ctx.lineWidth = 1;
            ctx.beginPath();
            ctx.moveTo(padX, Math.round(y) - 3.5);
            ctx.lineTo(padX + bodyW, Math.round(y) - 3.5);
            ctx.stroke();
            ctx.fillStyle = muted; ctx.font = `10.5px ${mono}`;
            ctx.textAlign = 'left'; ctx.textBaseline = 'top';
            ctx.fillText(k, padX, y);
            ctx.fillStyle = ink; ctx.font = `11px ${sans}`;
            lines.forEach((ln, i) => ctx.fillText(ln, padX + colW, y + i * 15));
          }
          y += Math.max(15, lines.length * 15) + 5;
        }
        y += 4;
      }
    }
    return y + padT;
  };

  const h = Math.ceil(run(probe.ctx, false));
  const { ctx, w, h: hh } = setupCanvas(cv, h);
  ctx.fillStyle = cssVar('--surface-1') || '#fff';
  ctx.fillRect(0, 0, w, hh);
  run(ctx, true);
}

/**
 * Tables, drawn on a canvas so the figure exporter can carry them.
 *
 * `tables` is a list of {caption, headers, rows, nums}: `nums` marks the
 * columns to right-align, which is every numeric one. Column widths come from
 * the widest cell actually present rather than from a fixed share, so a table
 * of short numbers does not leave two thirds of the sheet empty.
 *
 * Drawn rather than written as PDF text operators for the same reason the
 * methods section is: this way the recorder treats it like any figure and the
 * numbers arrive as selectable text that a reader can copy out.
 */
export function drawTables(cv, { tables, title = null }) {
  const probe = setupCanvas(cv, 10);
  const sans = cssVar('--sans') || 'sans-serif';
  const padX = 12, lineH = 14, capH = 22, gap = 18, cellPad = 12;
  const W = probe.w;
  const avail = W - padX * 2;

  /*
   * Break points inside a long token, so a column header like "Posterior
   * propagation (backward)" and a file name like
   * "RP3_L3_May14_n2_Results_n1_dend(t2-a6).csv" can be split.
   *
   * Without this the widest single word sets the column width, the table runs
   * off the right edge of the sheet, and the columns past that edge are simply
   * not in the exported PDF — which is how a counts table loses half its
   * classes without anything saying so.
   */
  const tokens = (text) => String(text)
    .split(/(\s+)/)
    // Break after an underscore, hyphen or slash, but NOT after an opening
    // bracket: "(forward)" split there left a line ending in a lone "(" and
    // the next beginning "forward)", which reads worse than the long word.
    .flatMap((w) => (w.trim() ? w.split(/(?<=[_\-/])/) : [w]))
    .filter((w) => w !== '');

  const wrapTo = (ctx, text, font, maxW) => {
    ctx.font = font;
    const parts = tokens(text);
    const lines = [];
    let cur = '';
    for (const part of parts) {
      if (/^\s+$/.test(part)) { if (cur) cur += ' '; continue; }
      const next = cur + part;
      if (ctx.measureText(next).width <= maxW || !cur) cur = next;
      else { lines.push(cur.trimEnd()); cur = part; }
    }
    if (cur) lines.push(cur.trimEnd());
    return lines.length ? lines : [''];
  };

  const HF = `600 10px ${sans}`, BF = `10px ${sans}`;

  /**
   * Column widths that fit `avail`.
   *
   * A column is never narrower than the longest word its header cannot break,
   * because a header squeezed past that does not wrap — it overlaps the
   * column beside it, and two class names printed over each other are less
   * use than either alone. So the search is over how tightly the headers wrap,
   * not over how far the columns can be crushed: the widest target that fits
   * wins, and the floor is whatever the words themselves need.
   */
  const planOne = (ctx, t) => {
    const cols = t.headers.length;
    const bodyNat = new Array(cols).fill(0);
    const wordNat = new Array(cols).fill(0);   // longest unbreakable piece
    for (let c = 0; c < cols; c++) {
      ctx.font = BF;
      for (const r of t.rows) {
        const wv = ctx.measureText(String(r[c] ?? '')).width;
        if (wv > bodyNat[c]) bodyNat[c] = wv;
      }
      ctx.font = HF;
      for (const piece of tokens(t.headers[c] ?? '')) {
        if (/^\s+$/.test(piece)) continue;
        const wv = ctx.measureText(piece).width;
        if (wv > wordNat[c]) wordNat[c] = wv;
      }
    }
    const isNum = (c) => t.nums && t.nums.includes(c);
    const widthsAt = (target) => {
      const wid = new Array(cols);
      for (let c = 0; c < cols; c++) {
        // Text columns get room to stay readable; number columns are narrow
        // by nature and only their header needs the space.
        const t2 = isNum(c) ? target : Math.max(target, 150);
        const lines = wrapTo(ctx, t.headers[c] ?? '', HF, Math.max(t2, wordNat[c]));
        ctx.font = HF;
        const hw = Math.max(0, ...lines.map((l) => ctx.measureText(l).width));
        wid[c] = Math.max(bodyNat[c], hw, wordNat[c]) + cellPad;
      }
      return wid;
    };
    for (const target of [400, 220, 150, 110, 86, 68, 56, 44]) {
      const wid = widthsAt(target);
      if (wid.reduce((x, y) => x + y, 0) <= avail) return wid;
    }
    return widthsAt(44);
  };

  // Lay every table out once, measuring on the same context that will draw.
  const plan = tables.map((t) => {
    const wid = planOne(probe.ctx, t);
    const head = t.headers.map((h, c) => wrapTo(probe.ctx, h, HF, wid[c] - cellPad));
    const headLines = Math.max(1, ...head.map((l) => l.length));
    const body = t.rows.map((r) => r.map((v, c) => wrapTo(probe.ctx, v, BF, wid[c] - cellPad)));
    const rowLines = body.map((r) => Math.max(1, ...r.map((l) => l.length)));
    return { wid, head, headLines, body, rowLines };
  });

  const height = (title ? 26 : 8) + 8 + plan.reduce((h, pl, i) => h + capH
    + (pl.headLines + pl.rowLines.reduce((a, b) => a + b, 0)) * lineH
    + (tables[i].rows.length + 1) * 4 + gap, 0);

  /*
   * A last guarantee that nothing is drawn past the edge.
   *
   * The column search keeps a table inside the width whenever it can, but a
   * table with enough columns has a floor it cannot go below without its
   * headers overlapping. When that floor is still too wide, the whole thing is
   * scaled down instead — smaller type is a nuisance, whereas text drawn past
   * the canvas is simply absent from the sheet, and the vector exporter does
   * not clip, so it leaves the page without a mark to say anything is missing.
   */
  const widest = Math.max(0, ...plan.map((pl) => pl.wid.reduce((x, y) => x + y, 0)));
  const fit = widest > avail ? avail / widest : 1;

  const { ctx, w, h } = setupCanvas(cv, Math.ceil(height * fit));
  const ink = cssVar('--text-primary') || '#111';
  const ink2 = cssVar('--text-secondary') || '#333';
  const muted = cssVar('--text-muted') || '#666';
  const rule = cssVar('--border') || '#ddd';
  ctx.fillStyle = cssVar('--surface-1') || '#fff';
  ctx.fillRect(0, 0, w, h);

  if (fit < 1) ctx.scale(fit, fit);
  let y = title ? 8 : 0;
  if (title) {
    ctx.fillStyle = ink; ctx.font = `600 12px ${sans}`;
    ctx.textAlign = 'left'; ctx.textBaseline = 'top';
    ctx.fillText(title, padX, y); y += 26;
  }
  tables.forEach((t, ti) => {
    const pl = plan[ti];
    if (t.caption) {
      ctx.fillStyle = ink2; ctx.font = `600 10.5px ${sans}`;
      ctx.textAlign = 'left'; ctx.textBaseline = 'top';
      ctx.fillText(t.caption, padX, y);
    }
    y += capH;
    const cellX = []; let x = padX;
    for (let c = 0; c < pl.wid.length; c++) { cellX.push(x); x += pl.wid[c]; }
    const right = x;

    const drawRow = (lines, nLines, bold) => {
      ctx.font = bold ? HF : BF;
      ctx.textBaseline = 'top';
      for (let c = 0; c < pl.wid.length; c++) {
        const num = !bold && t.nums && t.nums.includes(c);
        ctx.fillStyle = bold ? ink2 : ink;
        ctx.textAlign = num ? 'right' : 'left';
        const xx = num ? cellX[c] + pl.wid[c] - cellPad / 2 : cellX[c];
        (lines[c] || ['']).forEach((ln, i) => ctx.fillText(ln, xx, y + i * lineH + 1));
      }
      y += nLines * lineH + 4;
      ctx.strokeStyle = rule; ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(padX, Math.round(y) - 2.5);
      ctx.lineTo(right, Math.round(y) - 2.5);
      ctx.stroke();
    };
    drawRow(pl.head, pl.headLines, true);
    pl.body.forEach((r, i) => drawRow(r, pl.rowLines[i], false));
    y += gap;
  });
  if (!tables.length) {
    ctx.fillStyle = muted; ctx.font = `11px ${sans}`;
    ctx.textAlign = 'left'; ctx.textBaseline = 'top';
    ctx.fillText('no tables on this sheet', padX, y);
  }
}

/**
 * One trace close up, marked with what the peak metrics measured on it.
 *
 * The solid line is the trace the metrics were taken from — smoothed, and
 * drift-removed when that is on — not the ΔF/F₀ trace the Events figure
 * draws, which is shown faint behind it. The 30% onset and offset are
 * crossings of the SOLID line; against the faint one they would look wrong
 * wherever smoothing has moved the signal, and that is the confusion this
 * figure exists to clear up.
 *
 * For each peak: the baseline it was measured from (dashed), the 30% level
 * the onset and offset are crossings of (dotted), the rise and decay as shaded
 * areas, the amplitude as a bar, and the onset and offset as dots — hollow
 * where none was found. A truncated peak has a faint decay and a dashed end,
 * because the next event arrived before it came back down and its offset is
 * where the search stopped, not a measured one. Colour is the class of the
 * component the peak belongs to.
 *
 * Wider than `detailSpan` seconds only the selected peak is fully annotated;
 * the rest keep their class-coloured ring. Every annotation on every peak at
 * a whole-recording span is a solid block of marks, not a figure.
 *
 * traces: [{ label, col, raw, y, peaks: [{ m, cls, col }] }]
 * win:    [t0, t1], or null for the whole recording
 * sel:    { ti, k } — trace index and peak index of the selected peak
 */
export function drawPeakInspector(cv, {
  t, traces, win = null, sel = null, unit = '', title = null,
  threshold = 0.30, detailSpan = 120, mainH = 300, ovH = 44,
  rawLabel = 'ΔF/F₀ before smoothing',
  // { head, rows: [{ label, value, counted, why }] } — the selected peak's
  // values, drawn beside it so they travel with the figure into an export.
  selInfo = null,
}) {
  const sans = cssVar('--sans') || 'sans-serif';
  const mono = cssVar('--mono') || 'monospace';
  const ink = cssVar('--text-primary'), ink2 = cssVar('--text-secondary');
  const muted = cssVar('--text-muted'), grid = cssVar('--grid'), border = cssVar('--border');
  const surf = cssVar('--surface-1') || '#ffffff';
  const accent = cssVar('--series-1') || '#2a6fdb';

  // The key runs to about 1,150 px; narrower than that it takes two lines,
  // and the plot moves down to make room rather than having the key run off.
  const keyRows = (cv.clientWidth || 800) < 1180 ? 2 : 1;
  const padL = 64, padR = 16, padT = (title ? 50 : 30) + (keyRows - 1) * 16;
  /*
   * Whether the peak counts in every measurement ('full', a filled dot) or
   * only some ('partial', half filled) — truncated, or no onset found. Shape
   * rather than colour, because colour on this figure already means class.
   */
  let ctx = null;
  const countMark = (x, y, kind) => {
    const r = 3.4;
    ctx.save();
    ctx.lineWidth = 1.2;
    ctx.beginPath(); ctx.arc(x, y, r, 0, Math.PI * 2);
    if (kind === 'full') { ctx.fill(); ctx.stroke(); } else {
      ctx.save(); ctx.fillStyle = surf; ctx.fill(); ctx.restore();
      ctx.stroke();
      // left half filled: counted in part
      ctx.beginPath(); ctx.moveTo(x, y - r); ctx.arc(x, y, r, -Math.PI / 2, Math.PI / 2, true);
      ctx.closePath(); ctx.fill();
    }
    ctx.restore();
  };
  const yTop = padT, yBot = padT + mainH;
  const ovTop = yBot + 30, ovBot = ovTop + ovH;
  const H = ovBot + 40;
  const setup = setupCanvas(cv, H);
  ctx = setup.ctx;
  const w = setup.w;
  const plotW = w - padL - padR;
  const n = t.length;
  const lo0 = t[0], hi0 = t[n - 1];
  const t0 = win ? win[0] : lo0, t1 = win ? win[1] : hi0;
  const X = (s) => padL + ((s - t0) / Math.max(t1 - t0, 1e-9)) * plotW;
  const idxAt = (s) => {
    let a = 0, b = n - 1;
    while (a < b) { const m = (a + b) >> 1; if (t[m] < s) a = m + 1; else b = m; }
    return a;
  };
  const i0 = Math.max(0, idxAt(t0) - 1), i1 = Math.min(n - 1, idxAt(t1) + 1);
  const detail = (t1 - t0) <= detailSpan;

  // ---- y range over what is in view, both lines and every visible baseline
  let lo = Infinity, hi = -Infinity;
  for (const tr of traces) {
    for (const arr of [tr.raw, tr.y]) {
      if (!arr) continue;
      for (let j = i0; j <= i1; j++) {
        const v = arr[j];
        if (v < lo) lo = v; if (v > hi) hi = v;
      }
    }
    for (const p of tr.peaks) {
      if (p.m.offT < t0 || p.m.onT > t1) continue;
      if (p.m.baseline < lo) lo = p.m.baseline;
    }
  }
  if (!(hi > lo)) { lo = (Number.isFinite(lo) ? lo : 0) - 1; hi = lo + 2; }
  const padY = (hi - lo) * 0.08;
  lo -= padY; hi += padY;
  const Y = (v) => yBot - ((v - lo) / (hi - lo)) * mainH;
  const Yc = (v) => Math.max(yTop, Math.min(yBot, Y(v)));
  const Xc = (s) => Math.max(padL, Math.min(padL + plotW, X(s)));

  // ---- title and key
  ctx.textBaseline = 'alphabetic';
  if (title) {
    ctx.fillStyle = ink; ctx.font = `600 12px ${sans}`; ctx.textAlign = 'left';
    ctx.fillText(title, padL, 16);
  }
  {
    let ky = title ? 34 : 14;
    let kx = padL;
    ctx.font = `10px ${sans}`; ctx.textBaseline = 'middle'; ctx.textAlign = 'left';
    const item = (draw, label) => {
      if (keyRows > 1 && kx > padL && kx + 24 + ctx.measureText(label).width > w - padR) {
        kx = padL; ky += 16;
      }
      draw(kx, ky);
      ctx.fillStyle = ink2;
      ctx.fillText(label, kx + 24, ky);
      kx += 24 + ctx.measureText(label).width + 16;
    };
    const seg = (dash, alpha, lw) => (x, y) => {
      ctx.save(); ctx.strokeStyle = ink2; ctx.globalAlpha = alpha; ctx.lineWidth = lw;
      ctx.setLineDash(dash);
      ctx.beginPath(); ctx.moveTo(x, y); ctx.lineTo(x + 18, y); ctx.stroke(); ctx.restore();
    };
    item(seg([], 1, 1.6), 'measured trace');
    item(seg([], 0.35, 1), rawLabel);
    item(seg([5, 4], 0.9, 1), 'baseline');
    item(seg([2, 3], 0.9, 1), `${Math.round(threshold * 100)}% level`);
    item((x, y) => {
      ctx.save(); ctx.fillStyle = ink2; ctx.globalAlpha = 0.42;
      ctx.fillRect(x, y - 5, 9, 10); ctx.globalAlpha = 0.12; ctx.fillRect(x + 9, y - 5, 9, 10);
      ctx.restore();
    }, 'rise · decay');
    item((x, y) => {
      ctx.save(); ctx.strokeStyle = ink2; ctx.lineWidth = 1.5;
      ctx.beginPath(); ctx.moveTo(x + 9, y + 6); ctx.lineTo(x + 9, y - 6); ctx.stroke();
      ctx.restore();
    }, 'amplitude');
    item((x, y) => {
      ctx.save(); ctx.fillStyle = ink2;
      ctx.beginPath(); ctx.arc(x + 5, y, 3, 0, Math.PI * 2); ctx.fill();
      ctx.strokeStyle = ink2; ctx.lineWidth = 1.2;
      ctx.beginPath(); ctx.arc(x + 14, y, 3, 0, Math.PI * 2); ctx.stroke();
      ctx.restore();
    }, 'onset/offset · not found');
    item((x, y) => {
      ctx.save(); ctx.fillStyle = ink2; ctx.strokeStyle = ink2; ctx.lineWidth = 1.2;
      countMark(x + 5, y, 'full');
      countMark(x + 15, y, 'partial');
      ctx.restore();
    }, 'counted in all metrics · some');
    if (!detail) {
      ctx.fillStyle = muted;
      ctx.fillText(`zoom below ${detailSpan} s to mark every peak`, kx, ky);
    }
  }

  // ---- grid and axes
  const xt = niceTicks(t0, t1, 9);
  const yt = niceTicks(lo, hi, 6);
  const yStep = yt.length > 1 ? yt[1] - yt[0] : (hi - lo);
  ctx.strokeStyle = grid; ctx.lineWidth = 1; ctx.beginPath();
  for (const v of xt) { const x = Math.round(X(v)) + 0.5; ctx.moveTo(x, yTop); ctx.lineTo(x, yBot); }
  for (const v of yt) { const y = Math.round(Y(v)) + 0.5; ctx.moveTo(padL, y); ctx.lineTo(padL + plotW, y); }
  ctx.stroke();
  ctx.fillStyle = muted; ctx.font = `10px ${mono}`;
  ctx.textAlign = 'right'; ctx.textBaseline = 'middle';
  for (const v of yt) ctx.fillText(fmtTick(v, yStep), padL - 6, Y(v));
  const xStep = xt.length > 1 ? xt[1] - xt[0] : (t1 - t0);
  ctx.textAlign = 'center'; ctx.textBaseline = 'top';
  for (const v of xt) ctx.fillText(fmtTick(v, xStep), X(v), yBot + 5);

  const step = Math.max(1, Math.floor((i1 - i0) / (plotW * 2)));
  const line = (arr, col, alpha, lw) => {
    if (!arr) return;
    ctx.save();
    ctx.globalAlpha = alpha; ctx.strokeStyle = col; ctx.lineWidth = lw;
    ctx.beginPath();
    for (let j = i0; j <= i1; j += step) {
      const px = Xc(t[j]), py = Yc(arr[j]);
      if (j === i0) ctx.moveTo(px, py); else ctx.lineTo(px, py);
    }
    ctx.stroke();
    ctx.restore();
  };
  // Shade between the measured trace and the baseline over [a, b] (indices).
  const area = (y, a, b, base, col, alpha) => {
    a = Math.max(a, i0); b = Math.min(b, i1);
    if (b <= a) return;
    ctx.save(); ctx.globalAlpha = alpha; ctx.fillStyle = col;
    ctx.beginPath();
    ctx.moveTo(Xc(t[a]), Yc(base));
    for (let j = a; j <= b; j++) ctx.lineTo(Xc(t[j]), Yc(y[j]));
    ctx.lineTo(Xc(t[b]), Yc(base));
    ctx.closePath(); ctx.fill(); ctx.restore();
  };
  const hline = (v, ta, tb, col, dash) => {
    if (tb < t0 || ta > t1) return;
    ctx.save(); ctx.strokeStyle = col; ctx.lineWidth = 1; ctx.globalAlpha = 0.9;
    ctx.setLineDash(dash);
    const y = Math.round(Yc(v)) + 0.5;
    ctx.beginPath(); ctx.moveTo(Xc(ta), y); ctx.lineTo(Xc(tb), y); ctx.stroke();
    ctx.restore();
  };
  const visible = (m) => m.offT >= t0 && m.onT <= t1;
  const isSel = (ti, k) => sel && sel.ti === ti && sel.k === k;

  // ---- the selected peak's extent, behind everything
  if (sel && traces[sel.ti] && traces[sel.ti].peaks[sel.k]) {
    const m = traces[sel.ti].peaks[sel.k].m;
    if (visible(m)) {
      ctx.save(); ctx.fillStyle = accent; ctx.globalAlpha = 0.07;
      ctx.fillRect(Xc(m.onT), yTop, Math.max(2, Xc(m.offT) - Xc(m.onT)), mainH);
      ctx.restore();
    }
  }

  // ---- traces before smoothing, faint
  for (const tr of traces) line(tr.raw, tr.col, 0.3, 1);

  // ---- rise and decay areas
  traces.forEach((tr, ti) => {
    if (!tr.y) return;
    tr.peaks.forEach((p, k) => {
      const m = p.m;
      if (!visible(m) || !(detail || isSel(ti, k))) return;
      area(tr.y, m.onIndex, m.peakIndex, m.baseline, p.col, 0.42);
      area(tr.y, m.peakIndex, m.offIndex, m.baseline, p.col, m.truncated ? 0.05 : 0.14);
    });
  });

  // ---- the measured traces
  for (const tr of traces) line(tr.y, tr.col, 1, 1.6);

  // ---- per-peak marks
  const hits = [];
  traces.forEach((tr, ti) => {
    if (!tr.y) return;
    tr.peaks.forEach((p, k) => {
      const m = p.m;
      if (m.peakT < t0 || m.peakT > t1) {
        if (!visible(m)) return;
      }
      const full = detail || isSel(ti, k);
      const px = X(m.peakT), py = Yc(m.value);
      if (full && visible(m)) {
        hline(m.baseline, m.onT, m.offT, ink2, [5, 4]);
        hline(m.baseline + threshold * m.amplitude, m.onT, m.offT, ink2, [2, 3]);
        if (m.peakT >= t0 && m.peakT <= t1) {
          // Amplitude: from the baseline up to the maximum.
          ctx.save(); ctx.strokeStyle = p.col; ctx.lineWidth = 1.5;
          const yb = Yc(m.baseline);
          ctx.beginPath(); ctx.moveTo(Math.round(px) + 0.5, yb); ctx.lineTo(Math.round(px) + 0.5, py);
          ctx.moveTo(px - 3, yb); ctx.lineTo(px + 3, yb);
          ctx.stroke(); ctx.restore();
        }
        const dot = (ts, v, found) => {
          if (ts < t0 || ts > t1) return;
          ctx.beginPath(); ctx.arc(X(ts), Yc(v), 3.2, 0, Math.PI * 2);
          if (found) {
            ctx.fillStyle = p.col; ctx.fill();
            ctx.strokeStyle = surf; ctx.lineWidth = 1; ctx.stroke();
          } else {
            ctx.fillStyle = surf; ctx.fill();
            ctx.strokeStyle = p.col; ctx.lineWidth = 1.4; ctx.stroke();
          }
        };
        dot(m.onT, tr.y[m.onIndex], m.riseTime !== null);
        dot(m.offT, tr.y[m.offIndex], !m.truncated);
        if (m.truncated && m.offT >= t0 && m.offT <= t1) {
          ctx.save(); ctx.strokeStyle = p.col; ctx.globalAlpha = 0.8; ctx.setLineDash([3, 3]);
          const xo = Math.round(X(m.offT)) + 0.5;
          ctx.beginPath(); ctx.moveTo(xo, Yc(tr.y[m.offIndex]) - 14); ctx.lineTo(xo, Yc(m.baseline));
          ctx.stroke(); ctx.restore();
          ctx.fillStyle = p.col; ctx.font = `9px ${sans}`;
          ctx.textAlign = 'center'; ctx.textBaseline = 'bottom';
          ctx.fillText('truncated', xo, Yc(tr.y[m.offIndex]) - 15);
        }
      }
      if (m.peakT >= t0 && m.peakT <= t1) {
        const sl = isSel(ti, k);
        ctx.beginPath(); ctx.arc(px, py, sl ? 6 : 4, 0, Math.PI * 2);
        ctx.fillStyle = surf; ctx.fill();
        ctx.strokeStyle = p.col; ctx.lineWidth = sl ? 2.6 : 1.5; ctx.stroke();
        if (p.counted) {
          ctx.fillStyle = ink2; ctx.strokeStyle = ink2;
          countMark(px, Math.max(yTop + 5, py - (sl ? 6 : 4) - 7), p.counted);
        }
        hits.push({ x: px, y: py, ti, k });
      }
    });
  });

  // ---- the selected peak's values, in a box beside it
  if (selInfo && sel && traces[sel.ti] && traces[sel.ti].peaks[sel.k]) {
    const pk = traces[sel.ti].peaks[sel.k];
    const m = pk.m;
    if (m.peakT >= t0 && m.peakT <= t1) {
      const px = X(m.peakT), py = Yc(m.value);
      const rowH = 13, pad = 7, gapC = 14;
      ctx.font = `600 10.5px ${sans}`;
      const headW = ctx.measureText(selInfo.head).width;
      ctx.font = `10px ${sans}`;
      const labW = Math.max(...selInfo.rows.map((r) => ctx.measureText(r.label).width));
      ctx.font = `10px ${mono}`;
      const valW = Math.max(...selInfo.rows.map((r) =>
        ctx.measureText(r.counted ? r.value : `— ${r.why}`).width));
      const bw = Math.max(headW, labW + gapC + valW) + pad * 2;
      const bh = pad * 2 + 15 + selInfo.rows.length * rowH;
      /*
       * Wherever it hides least: beside the peak on either side, or in a top
       * corner. Scored by how much of the drawn traces would fall under the
       * box, with the selected peak itself ruled out — covering the thing
       * the box describes would defeat it.
       */
      const by = yTop + 6;
      const clampBx = (x) => Math.max(padL + 4, Math.min(x, padL + plotW - 4 - bw));
      const cands = [px + 18, px - 18 - bw, padL + 4, padL + plotW - 4 - bw].map(clampBx);
      const cover = (bx) => {
        if (px + 8 > bx && px - 8 < bx + bw && py - 8 < by + bh) return Infinity;
        let n = 0;
        for (const tr of traces) {
          if (!tr.y) continue;
          for (let j = i0; j <= i1; j++) {
            const x = X(t[j]);
            if (x >= bx && x <= bx + bw && Yc(tr.y[j]) <= by + bh) n++;
          }
        }
        // A short reach to the peak reads better than a long one, all else equal.
        return n + Math.abs(bx + bw / 2 - px) / plotW;
      };
      let bx = cands[0], best = Infinity;
      for (const c of cands) { const sc = cover(c); if (sc < best) { best = sc; bx = c; } }
      ctx.save();
      ctx.strokeStyle = pk.col; ctx.globalAlpha = 0.6; ctx.lineWidth = 1;
      ctx.setLineDash([2, 2]);
      ctx.beginPath();
      ctx.moveTo(bx < px ? bx + bw : bx, Math.min(by + bh, py));
      ctx.lineTo(px, py);
      ctx.stroke();
      ctx.restore();
      ctx.save();
      ctx.globalAlpha = 0.94; ctx.fillStyle = surf;
      ctx.fillRect(bx, by, bw, bh);
      ctx.globalAlpha = 1; ctx.strokeStyle = pk.col; ctx.lineWidth = 1.2;
      ctx.strokeRect(bx + 0.5, by + 0.5, bw - 1, bh - 1);
      ctx.restore();
      ctx.fillStyle = pk.col; ctx.fillRect(bx, by, 3, bh);
      ctx.textBaseline = 'middle';
      ctx.fillStyle = ink; ctx.font = `600 10.5px ${sans}`; ctx.textAlign = 'left';
      ctx.fillText(selInfo.head, bx + pad, by + pad + 6);
      selInfo.rows.forEach((r, i) => {
        const y = by + pad + 15 + i * rowH + rowH / 2;
        ctx.font = `10px ${sans}`; ctx.textAlign = 'left';
        ctx.fillStyle = r.counted ? ink2 : muted;
        ctx.fillText(r.label, bx + pad, y);
        ctx.font = `10px ${mono}`; ctx.textAlign = 'right';
        ctx.fillStyle = r.counted ? ink : muted;
        ctx.fillText(r.counted ? r.value : `— ${r.why}`, bx + bw - pad, y);
      });
    }
  }

  ctx.strokeStyle = border; ctx.lineWidth = 1;
  ctx.strokeRect(padL + 0.5, yTop + 0.5, plotW - 1, mainH - 1);
  if (unit) {
    ctx.save();
    ctx.fillStyle = ink2; ctx.font = `11px ${sans}`;
    ctx.translate(14, yTop + mainH / 2); ctx.rotate(-Math.PI / 2);
    ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    ctx.fillText(unit, 0, 0);
    ctx.restore();
  }

  // ---- overview: the whole recording, with the window marked
  const OX = (s) => padL + ((s - lo0) / Math.max(hi0 - lo0, 1e-9)) * plotW;
  let olo = Infinity, ohi = -Infinity;
  for (const tr of traces) {
    if (!tr.y) continue;
    for (const v of tr.y) { if (v < olo) olo = v; if (v > ohi) ohi = v; }
  }
  if (!(ohi > olo)) { olo = 0; ohi = 1; }
  const OY = (v) => ovBot - 3 - ((v - olo) / (ohi - olo)) * (ovH - 8);
  ctx.fillStyle = muted; ctx.font = `10px ${sans}`;
  ctx.textAlign = 'right'; ctx.textBaseline = 'middle';
  ctx.fillText('whole', padL - 6, ovTop + ovH / 2 - 6);
  ctx.fillText('recording', padL - 6, ovTop + ovH / 2 + 6);
  const ostep = Math.max(1, Math.floor(n / (plotW * 2)));
  for (const tr of traces) {
    if (!tr.y) continue;
    ctx.save(); ctx.strokeStyle = tr.col; ctx.lineWidth = 1; ctx.globalAlpha = 0.8;
    ctx.beginPath();
    for (let j = 0; j < n; j += ostep) {
      if (j === 0) ctx.moveTo(OX(t[j]), OY(tr.y[j])); else ctx.lineTo(OX(t[j]), OY(tr.y[j]));
    }
    ctx.stroke(); ctx.restore();
    for (const p of tr.peaks) {
      ctx.fillStyle = p.col;
      ctx.fillRect(Math.round(OX(p.m.peakT)), ovBot - 3, 1.5, 3);
    }
  }
  if (win) {
    const a = OX(t0), b = Math.max(OX(t1), a + 2);
    ctx.save(); ctx.fillStyle = accent; ctx.globalAlpha = 0.14;
    ctx.fillRect(a, ovTop, b - a, ovH);
    ctx.globalAlpha = 1; ctx.strokeStyle = accent; ctx.lineWidth = 1.2;
    ctx.strokeRect(a + 0.5, ovTop + 0.5, b - a - 1, ovH - 1);
    ctx.restore();
  }
  ctx.strokeStyle = border; ctx.lineWidth = 1;
  ctx.strokeRect(padL + 0.5, ovTop + 0.5, plotW - 1, ovH - 1);
  const ot = niceTicks(lo0, hi0, 9);
  ctx.fillStyle = muted; ctx.font = `10px ${mono}`;
  ctx.textAlign = 'center'; ctx.textBaseline = 'top';
  for (const v of ot) ctx.fillText(fmt(v), OX(v), ovBot + 4);
  ctx.fillStyle = ink2; ctx.font = `11px ${sans}`;
  ctx.fillText('time (s)', padL + plotW / 2, ovBot + 20);

  return { padL, plotW, t0, t1, yTop, yBot, ovTop, ovBot, lo0, hi0, hits };
}
