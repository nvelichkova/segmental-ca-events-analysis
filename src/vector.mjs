/**
 * Recording 2D context, and vector emitters for it.
 *
 * WHY THIS EXISTS
 *
 * Every figure on this page is drawn with the canvas 2D API, and a canvas is
 * pixels. Exported to PDF it arrives as one flat image per sheet: fine to read,
 * useless to edit. Opened in Illustrator there is nothing to select — no text
 * to retype, no line to recolour, no bar to nudge — and enlarging it shows the
 * pixel grid.
 *
 * The fix is not to rewrite fifteen drawing functions against a second
 * graphics API. It is to hand them an object that answers to the same API and
 * writes down what it was asked to do. `setupCanvas` is the one place every
 * figure obtains its context, so swapping the object there captures all of
 * them, and the drawing code never learns that anything changed.
 *
 * The recording is then replayed into PDF path and text operators, so the
 * exported sheet holds real vector objects. The same recording replays into
 * SVG, which is the better format to hand Illustrator when the fonts matter
 * (see `opsToSVG`).
 *
 * MEASUREMENT
 *
 * Layout in the drawing code is computed from `measureText`: labels are
 * centred, right-aligned, wrapped and skipped by their measured width. A
 * recorder that guessed those widths would lay figures out differently from
 * the screen. So `measureText` is delegated to a real 2D context with the same
 * font, and the recorded geometry is identical to what the screen shows.
 */

/** One shared measuring context; a canvas is created only if one is needed. */
let MEASURE = null;
function measureCtx() {
  if (!MEASURE && typeof document !== 'undefined') {
    MEASURE = document.createElement('canvas').getContext('2d');
  }
  return MEASURE;
}

const IDENTITY = [1, 0, 0, 1, 0, 0];

/** a then b (apply a first). Both are canvas-order [a,b,c,d,e,f]. */
function matMul(m, n) {
  return [
    m[0] * n[0] + m[1] * n[2],
    m[0] * n[1] + m[1] * n[3],
    m[2] * n[0] + m[3] * n[2],
    m[2] * n[1] + m[3] * n[3],
    m[4] * n[0] + m[5] * n[2] + n[4],
    m[4] * n[1] + m[5] * n[3] + n[5],
  ];
}

/**
 * A canvas 2D context that records instead of rasterising.
 *
 * It implements exactly the surface the drawing code uses, and no more. An
 * unimplemented method would be a silent hole in an exported figure, so the
 * surface is kept small on purpose and anything new shows up immediately as a
 * TypeError during development rather than as a missing element in a file
 * someone has already sent to a journal.
 */
export class VecCtx {
  constructor(width, height) {
    this.width = width;
    this.height = height;
    this.ops = [];
    this.fillStyle = '#000';
    this.strokeStyle = '#000';
    this.lineWidth = 1;
    this.lineJoin = 'miter';
    this.lineCap = 'butt';
    this.font = '10px sans-serif';
    this.textAlign = 'start';
    this.textBaseline = 'alphabetic';
    this.globalAlpha = 1;
    this._dash = [];
    this._m = IDENTITY.slice();
    this._stack = [];
    this._path = [];
  }

  // ---- state ----------------------------------------------------------
  save() {
    this._stack.push({
      fillStyle: this.fillStyle,
      strokeStyle: this.strokeStyle,
      lineWidth: this.lineWidth,
      lineJoin: this.lineJoin,
      lineCap: this.lineCap,
      font: this.font,
      textAlign: this.textAlign,
      textBaseline: this.textBaseline,
      globalAlpha: this.globalAlpha,
      dash: this._dash.slice(),
      m: this._m.slice(),
    });
  }

  restore() {
    const s = this._stack.pop();
    if (!s) return;
    this.fillStyle = s.fillStyle; this.strokeStyle = s.strokeStyle;
    this.lineWidth = s.lineWidth; this.lineJoin = s.lineJoin; this.lineCap = s.lineCap;
    this.font = s.font; this.textAlign = s.textAlign; this.textBaseline = s.textBaseline;
    this.globalAlpha = s.globalAlpha; this._dash = s.dash; this._m = s.m;
  }

  setTransform(a, b, c, d, e, f) { this._m = [a, b, c, d, e, f]; }
  translate(x, y) { this._m = matMul([1, 0, 0, 1, x, y], this._m); }
  rotate(r) {
    const c = Math.cos(r), s = Math.sin(r);
    this._m = matMul([c, s, -s, c, 0, 0], this._m);
  }
  scale(x, y) { this._m = matMul([x, 0, 0, y, 0, 0], this._m); }
  setLineDash(d) { this._dash = Array.isArray(d) ? d.slice() : []; }
  getLineDash() { return this._dash.slice(); }

  /** The paint state an op is recorded with — resolved at call time, as canvas does. */
  _pen() {
    return {
      fill: this.fillStyle, stroke: this.strokeStyle,
      lineWidth: this.lineWidth, lineJoin: this.lineJoin, lineCap: this.lineCap,
      alpha: this.globalAlpha, dash: this._dash.slice(), m: this._m.slice(),
    };
  }

  // ---- rectangles -----------------------------------------------------
  fillRect(x, y, w, h) { this.ops.push({ t: 'rect', mode: 'f', x, y, w, h, ...this._pen() }); }
  strokeRect(x, y, w, h) { this.ops.push({ t: 'rect', mode: 's', x, y, w, h, ...this._pen() }); }

  /*
   * A canvas is cleared to transparent, and the figures paint their own
   * background where they want one. Nothing to record: a cleared region in a
   * vector file is simply the absence of objects, and emitting a white rect
   * for it would put an opaque box in Illustrator over anything placed behind.
   */
  clearRect() { /* no-op by design — see above */ }

  // ---- paths ----------------------------------------------------------
  beginPath() { this._path = []; }
  moveTo(x, y) { this._path.push(['M', x, y]); }
  lineTo(x, y) { this._path.push(['L', x, y]); }
  closePath() { this._path.push(['Z']); }
  bezierCurveTo(a, b, c, d, e, f) { this._path.push(['C', a, b, c, d, e, f]); }
  quadraticCurveTo(cx, cy, x, y) {
    const last = this._lastPoint();
    // Raise to a cubic: PDF has no quadratic operator, and SVG keeping one
    // would mean two code paths for the same curve.
    this._path.push(['C',
      last[0] + (2 / 3) * (cx - last[0]), last[1] + (2 / 3) * (cy - last[1]),
      x + (2 / 3) * (cx - x), y + (2 / 3) * (cy - y), x, y]);
  }

  _lastPoint() {
    for (let i = this._path.length - 1; i >= 0; i--) {
      const s = this._path[i];
      if (s[0] === 'M' || s[0] === 'L') return [s[1], s[2]];
      if (s[0] === 'C') return [s[5], s[6]];
    }
    return [0, 0];
  }

  /**
   * Circular arc, as four-per-turn cubic segments.
   *
   * Both output formats can draw a circle exactly — SVG has `A`, PDF has
   * nothing — so the arc is flattened to beziers once, here, rather than
   * twice in the emitters. Four segments per full turn is the standard
   * approximation and its error is well under a tenth of a pixel at the sizes
   * these figures use.
   */
  arc(cx, cy, r, a0, a1, ccw = false) {
    let span = a1 - a0;
    if (!ccw && span < 0) span = (span % (Math.PI * 2)) + Math.PI * 2;
    if (ccw && span > 0) span = (span % (Math.PI * 2)) - Math.PI * 2;
    if (Math.abs(span) < 1e-12) return;
    const n = Math.max(1, Math.ceil(Math.abs(span) / (Math.PI / 2)));
    const step = span / n;
    const k = (4 / 3) * Math.tan(step / 4);
    let th = a0;
    let px = cx + r * Math.cos(th), py = cy + r * Math.sin(th);
    if (!this._path.length) this._path.push(['M', px, py]);
    else this._path.push(['L', px, py]);
    for (let i = 0; i < n; i++) {
      const th2 = th + step;
      const x2 = cx + r * Math.cos(th2), y2 = cy + r * Math.sin(th2);
      this._path.push(['C',
        px - k * r * Math.sin(th), py + k * r * Math.cos(th),
        x2 + k * r * Math.sin(th2), y2 - k * r * Math.cos(th2),
        x2, y2]);
      th = th2; px = x2; py = y2;
    }
  }

  /** Rounded rectangle as a path, matching the canvas method's geometry. */
  roundRect(x, y, w, h, r = 0) {
    const rad = Math.min(Array.isArray(r) ? (r[0] || 0) : r, Math.abs(w) / 2, Math.abs(h) / 2);
    if (rad <= 0) {
      this._path.push(['M', x, y], ['L', x + w, y], ['L', x + w, y + h], ['L', x, y + h], ['Z']);
      return;
    }
    const k = rad * (1 - 0.5522847498);        // bezier handle for a quarter turn
    this._path.push(['M', x + rad, y]);
    this._path.push(['L', x + w - rad, y]);
    this._path.push(['C', x + w - k, y, x + w, y + k, x + w, y + rad]);
    this._path.push(['L', x + w, y + h - rad]);
    this._path.push(['C', x + w, y + h - k, x + w - k, y + h, x + w - rad, y + h]);
    this._path.push(['L', x + rad, y + h]);
    this._path.push(['C', x + k, y + h, x, y + h - k, x, y + h - rad]);
    this._path.push(['L', x, y + rad]);
    this._path.push(['C', x, y + k, x + k, y, x + rad, y]);
    this._path.push(['Z']);
  }

  ellipse(cx, cy, rx, ry, rot, a0, a1, ccw) {
    // Drawn as a unit arc under a local scale, so the arc code stays one copy.
    this.save();
    this.translate(cx, cy);
    if (rot) this.rotate(rot);
    this.scale(rx, ry);
    const keep = this._path;
    this._path = [];
    this.arc(0, 0, 1, a0, a1, ccw);
    const m = this._m;
    const tp = (x, y) => [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];
    for (const seg of this._path) {
      if (seg[0] === 'Z') { keep.push(seg); continue; }
      const out = [seg[0]];
      for (let i = 1; i < seg.length; i += 2) {
        const [px, py] = tp(seg[i], seg[i + 1]);
        out.push(px, py);
      }
      keep.push(out);
    }
    this._path = keep;
    this.restore();
  }

  rect(x, y, w, h) {
    this._path.push(['M', x, y], ['L', x + w, y], ['L', x + w, y + h], ['L', x, y + h], ['Z']);
  }

  stroke() {
    if (this._path.length) this.ops.push({ t: 'path', mode: 's', d: this._path.slice(), ...this._pen() });
  }
  fill() {
    if (this._path.length) this.ops.push({ t: 'path', mode: 'f', d: this._path.slice(), ...this._pen() });
  }
  clip() { /* not used by the figures; ignored rather than silently wrong */ }

  // ---- text -----------------------------------------------------------
  measureText(s) {
    const m = measureCtx();
    if (!m) return { width: String(s).length * 6 };
    m.font = this.font;
    return m.measureText(String(s));
  }

  _textOp(mode, str, x, y) {
    const text = String(str);
    if (!text) return;
    this.ops.push({
      t: 'text', mode, text, x, y,
      font: this.font, align: this.textAlign, baseline: this.textBaseline,
      // The width measured with the SCREEN font, so the emitters can place the
      // string where the screen puts it even when they draw it in another
      // face. Alignment is resolved from this, not re-measured downstream.
      width: this.measureText(text).width,
      ...this._pen(),
    });
  }

  fillText(s, x, y) { this._textOp('f', s, x, y); }
  strokeText(s, x, y) { this._textOp('s', s, x, y); }

  // ---- raster escape hatch --------------------------------------------
  createImageData(w, h) {
    const m = measureCtx();
    if (m) return m.createImageData(w, h);
    return { width: w, height: h, data: new Uint8ClampedArray(w * h * 4) };
  }

  /*
   * The kymograph is a per-pixel image and has no vector form — it is a
   * raster by nature, not by accident. It is recorded as an image and embedded
   * as one, which is the honest result: everything around it stays editable
   * and the heatmap itself arrives as a placed image.
   */
  putImageData(img, dx, dy) {
    this.ops.push({ t: 'image', img, x: dx, y: dy, w: img.width, h: img.height, m: this._m.slice(), alpha: 1 });
  }

  drawImage(src, dx, dy, dw, dh) {
    this.ops.push({ t: 'canvasImage', src, x: dx, y: dy,
      w: dw ?? src.width, h: dh ?? src.height, m: this._m.slice(), alpha: this.globalAlpha });
  }
}

// ---------------------------------------------------------------------------
// Colour
// ---------------------------------------------------------------------------

/** '#rgb', '#rrggbb', 'rgb()', 'rgba()' → {r,g,b,a} in 0..1, or null. */
export function parseColour(c) {
  const s = String(c || '').trim();
  let m = /^#([0-9a-f]{3})$/i.exec(s);
  if (m) {
    const v = m[1];
    return { r: parseInt(v[0] + v[0], 16) / 255, g: parseInt(v[1] + v[1], 16) / 255,
      b: parseInt(v[2] + v[2], 16) / 255, a: 1 };
  }
  m = /^#([0-9a-f]{6})$/i.exec(s);
  if (m) {
    const v = parseInt(m[1], 16);
    return { r: ((v >> 16) & 255) / 255, g: ((v >> 8) & 255) / 255, b: (v & 255) / 255, a: 1 };
  }
  m = /^rgba?\(([^)]+)\)/i.exec(s);
  if (m) {
    const p = m[1].split(',').map((x) => parseFloat(x));
    if (p.length >= 3 && p.every((x) => Number.isFinite(x))) {
      return { r: p[0] / 255, g: p[1] / 255, b: p[2] / 255,
        a: p.length > 3 && Number.isFinite(p[3]) ? p[3] : 1 };
    }
  }
  if (s === 'transparent') return { r: 0, g: 0, b: 0, a: 0 };
  return null;
}

// ---------------------------------------------------------------------------
// Fonts
// ---------------------------------------------------------------------------

/**
 * A canvas font shorthand, reduced to what a PDF base font needs.
 *
 * Only size, weight and slant survive. The family does not: the figures ask
 * for the page's own stacks, and embedding those would mean shipping font
 * programs. The base-14 faces are present in every reader, so the text stays
 * real text — selectable, searchable, editable — which is the whole point of
 * the exercise, at the cost of the exact letterforms. The SVG emitter keeps
 * the family name instead, and is the better route when the typeface matters.
 */
export function parseFont(f) {
  const s = String(f || '');
  const size = (/(\d+(?:\.\d+)?)px/.exec(s) || [, 10])[1];
  const bold = /\b(bold|[6-9]00)\b/.test(s);
  const italic = /\bitalic\b/.test(s);
  const mono = /\bmono|courier|consolas|menlo|ui-monospace/i.test(s);
  return { size: Number(size), bold, italic, mono, family: s };
}

/** PDF base-14 name for a parsed font. */
export function baseFontName({ bold, italic, mono }) {
  if (mono) return `Courier${bold && italic ? '-BoldOblique' : bold ? '-Bold' : italic ? '-Oblique' : ''}`;
  return `Helvetica${bold && italic ? '-BoldOblique' : bold ? '-Bold' : italic ? '-Oblique' : ''}`;
}

/**
 * Where the baseline sits, relative to the y the drawing code passed.
 *
 * Canvas offsets text from a chosen baseline; PDF and SVG both place it on the
 * alphabetic baseline, so the difference has to be added back. The fractions
 * of the em below are the usual approximations for a sans face and are within
 * a pixel at the 9–12px sizes these figures use — the labels sit where the
 * screen puts them.
 */
export function baselineShift(baseline, size) {
  switch (baseline) {
    case 'top': case 'hanging': return size * 0.80;
    case 'middle': return size * 0.29;
    case 'bottom': case 'ideographic': return -size * 0.21;
    default: return 0;                       // alphabetic
  }
}

/** Left edge of a run, from the alignment it was drawn with. */
export function alignShift(align, width) {
  if (align === 'center') return -width / 2;
  if (align === 'right' || align === 'end') return -width;
  return 0;
}

// ---------------------------------------------------------------------------
// Character handling for the base-14 fonts
// ---------------------------------------------------------------------------

/**
 * The non-ASCII characters these figures actually use, and where each is found.
 *
 * The base-14 fonts are not Unicode. Every character outside ASCII has to be
 * placed deliberately: in WinAnsi where the text faces have it, in the Symbol
 * face where only that has it, and otherwise as the nearest honest ASCII. The
 * alternative — dropping what does not encode — turns a minus sign into
 * nothing and an axis label into a lie, so there is no silent fallback here.
 */
const WINANSI = {
  '—': 0x97, '–': 0x96, '·': 0xb7, '…': 0x85,
  '²': 0xb2, '×': 0xd7, 'µ': 0xb5, '±': 0xb1,
  '÷': 0xf7, '°': 0xb0, '’': 0x92, '‘': 0x91,
  '“': 0x93, '”': 0x94, ' ': 0x20,
};

/** Characters the Symbol face carries and the text faces do not. */
const SYMBOL = {
  'Δ': 0x44,        // Delta
  'σ': 0x73,        // sigma
  'μ': 0x6d,        // mu
  '→': 0xae,        // rightwards arrow
  '←': 0xac,        // leftwards arrow — the "you are here" marker in the
                    // per-recording counts table, which arrived as "?"
  '↔': 0xab,        // left-right arrow
  '≥': 0xb3,        // >=
  '≤': 0xa3,        // <=
  '−': 0x2d,        // true minus
  '√': 0xd6,
  /*
   * Greek added as the generated methods text started using it. The Symbol
   * face has the whole alphabet at the Latin code points of the same letter
   * name, so these are not arbitrary numbers: lambda sits where 'l' does.
   */
  'λ': 0x6c,        // lambda
  'α': 0x61,        // alpha
  'β': 0x62,        // beta
  'ρ': 0x72,        // rho
  'τ': 0x74,        // tau
  'ω': 0x77,        // omega
  'Σ': 0x53,        // Sigma
  'π': 0x70,        // pi
  '±': 0xb1,
  '×': 0xb4,
};

/** Last resort, where neither face has the character. */
const ASCII = {
  '₀': '0', '₁': '1', '₂': '2', '₃': '3', '₄': '4',
  '⁰': '0', '¹': '1', '³': '3', '⁴': '4',
  '∓': '-+', '⊣': '-|', '≈': '~', '≠': '!=',
};

/**
 * Split a string into runs, each in one PDF font.
 *
 * @returns [{symbol: boolean, codes: number[], text: string}]
 */
export function textRuns(str) {
  const runs = [];
  const push = (symbol, code, ch) => {
    const last = runs[runs.length - 1];
    if (last && last.symbol === symbol) { last.codes.push(code); last.text += ch; }
    else runs.push({ symbol, codes: [code], text: ch });
  };
  for (const ch of String(str)) {
    const c = ch.codePointAt(0);
    if (c < 128) { push(false, c, ch); continue; }
    if (WINANSI[ch] !== undefined) { push(false, WINANSI[ch], ch); continue; }
    if (SYMBOL[ch] !== undefined) { push(true, SYMBOL[ch], ch); continue; }
    const sub = ASCII[ch];
    if (sub !== undefined) { for (const s of sub) push(false, s.charCodeAt(0), s); continue; }
    push(false, 0x3f, '?');                  // visible, rather than a silent gap
  }
  return runs;
}

/** Measure a string with an arbitrary canvas font, for per-run placement. */
export function measureWith(font, str) {
  const m = measureCtx();
  if (!m) return String(str).length * 6;
  m.font = font;
  return m.measureText(String(str)).width;
}
