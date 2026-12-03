/**
 * exportfig.mjs — PNG and PDF export for every figure in the page.
 *
 * The PDF is written by hand: a one-page document wrapping the figure as a
 * single image XObject. No library — inlining a PDF toolkit would roughly
 * double the file size for one feature, and the page has to stay emailable.
 *
 * The image stream is lossless (FlateDecode via CompressionStream, which emits
 * the zlib wrapper PDF expects). Where CompressionStream is missing the export
 * falls back to an embedded JPEG (DCTDecode), which is lossy — the caller is
 * told which it got.
 *
 * Page size is the figure's CSS size in points, so a figure prints at the size
 * it appears on screen; the image inside is at full device resolution, giving
 * roughly 190 dpi.
 */

import {
  parseColour, parseFont, baseFontName, baselineShift, alignShift,
  textRuns, measureWith,
} from './vector.mjs';

const PT_PER_PX = 0.75;              // 96 CSS dpi -> 72 pt/inch

const enc = (s) => {
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i) & 0xff;
  return out;
};

function concatBytes(parts) {
  let n = 0; for (const p of parts) n += p.length;
  const out = new Uint8Array(n);
  let o = 0; for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}

async function deflateBytes(bytes) {
  if (typeof CompressionStream === 'undefined') return null;
  try {
    const cs = new CompressionStream('deflate');   // zlib wrapper = PDF FlateDecode
    const stream = new Blob([bytes]).stream().pipeThrough(cs);
    return new Uint8Array(await new Response(stream).arrayBuffer());
  } catch (e) { return null; }
}

function rgbFromCanvas(cv) {
  const ctx = cv.getContext('2d');
  const { data } = ctx.getImageData(0, 0, cv.width, cv.height);
  const n = cv.width * cv.height;
  const rgb = new Uint8Array(n * 3);
  for (let i = 0, j = 0; i < n; i++) {
    const o = i * 4, a = data[o + 3] / 255;
    // flatten onto white: PDF images have no alpha here
    rgb[j++] = Math.round(data[o] * a + 255 * (1 - a));
    rgb[j++] = Math.round(data[o + 1] * a + 255 * (1 - a));
    rgb[j++] = Math.round(data[o + 2] * a + 255 * (1 - a));
  }
  return rgb;
}

function dataURLToBytes(url) {
  const b64 = url.slice(url.indexOf(',') + 1);
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/**
 * Build a single-page PDF wrapping `cv`.
 * @returns {{blob: Blob, lossless: boolean}}
 */
export async function canvasToPDF(cv, { title = 'figure', cssWidth = null, cssHeight = null } = {}) {
  const pxW = cv.width, pxH = cv.height;
  const cw = cssWidth || cv.clientWidth || pxW;
  const ch = cssHeight || cv.clientHeight || pxH;
  const pageW = Math.max(1, Math.round(cw * PT_PER_PX));
  const pageH = Math.max(1, Math.round(ch * PT_PER_PX));

  let imgBytes, filter, lossless;
  const flate = await deflateBytes(rgbFromCanvas(cv));
  if (flate) { imgBytes = flate; filter = '/FlateDecode'; lossless = true; }
  else {
    imgBytes = dataURLToBytes(cv.toDataURL('image/jpeg', 0.95));
    filter = '/DCTDecode'; lossless = false;
  }

  const content = `q\n${pageW} 0 0 ${pageH} 0 0 cm\n/Im0 Do\nQ\n`;
  const objs = [
    `<</Type/Catalog/Pages 2 0 R>>`,
    `<</Type/Pages/Kids[3 0 R]/Count 1>>`,
    `<</Type/Page/Parent 2 0 R/MediaBox[0 0 ${pageW} ${pageH}]` +
      `/Resources<</XObject<</Im0 4 0 R>>/ProcSet[/PDF/ImageC]>>/Contents 5 0 R>>`,
    null,   // 4: the image, assembled below because it carries a binary stream
    `<</Length ${content.length}>>\nstream\n${content}endstream`,
    `<</Title (${title.replace(/[()\\]/g, '')})/Producer (larval locomotor model)>>`,
  ];

  const parts = [];
  const offsets = [];
  let pos = 0;
  const push = (bytes) => { parts.push(bytes); pos += bytes.length; };

  push(enc('%PDF-1.4\n%\xE2\xE3\xCF\xD3\n'));
  for (let i = 0; i < objs.length; i++) {
    offsets[i + 1] = pos;
    if (i === 3) {
      const head = `4 0 obj\n<</Type/XObject/Subtype/Image/Width ${pxW}/Height ${pxH}` +
        `/ColorSpace/DeviceRGB/BitsPerComponent 8/Filter${filter}/Length ${imgBytes.length}>>\nstream\n`;
      push(enc(head)); push(imgBytes); push(enc('\nendstream\nendobj\n'));
    } else {
      push(enc(`${i + 1} 0 obj\n${objs[i]}\nendobj\n`));
    }
  }
  const xrefPos = pos;
  let xref = `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i <= objs.length; i++) {
    xref += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  }
  xref += `trailer\n<</Size ${objs.length + 1}/Root 1 0 R/Info 6 0 R>>\nstartxref\n${xrefPos}\n%%EOF\n`;
  push(enc(xref));

  return { blob: new Blob([concatBytes(parts)], { type: 'application/pdf' }), lossless };
}

/** A4 in points, portrait. */
export const A4 = { w: 595.28, h: 841.89 };

/**
 * Build a MULTI-PAGE PDF, one sheet per canvas, each fitted onto A4.
 *
 * Why A4 rather than the figure's own size: a one-page PDF cut to the figure's
 * dimensions is right for dropping a single panel into a slide, and wrong for
 * a report someone prints or circulates — it arrives as an odd-sized sheet
 * that no printer tray matches. A sheet per logical figure also beats one very
 * long page, which is unreadable on screen and unprintable on paper.
 *
 * Orientation is chosen per sheet from the content's own aspect ratio, because
 * the figures here differ: a trace stack is far wider than tall and a stacked
 * group of panels is far taller than wide, and forcing either into the other's
 * orientation wastes most of the sheet. PDF allows a MediaBox per page, so
 * this is a legitimate document rather than a trick.
 *
 * Each canvas is scaled to fit inside a margin, preserving aspect, and centred
 * horizontally; it sits at the top of the text block so successive sheets line
 * up. An optional caption is drawn by the CALLER into the canvas — this
 * function embeds no text of its own beyond the document title, so there is no
 * font to embed and the file stays small.
 */
export async function canvasesToA4PDF(canvases, { title = 'figures', margin = 36 } = {}) {
  const live = canvases.filter((c) => c && c.width && c.height);
  if (!live.length) throw new Error('nothing to export');

  // One image XObject per page, compressed up front so the object table below
  // can be laid out in a single pass.
  const images = [];
  let lossless = true;
  for (const cv of live) {
    const flate = await deflateBytes(rgbFromCanvas(cv));
    if (flate) images.push({ bytes: flate, filter: '/FlateDecode', w: cv.width, h: cv.height });
    else {
      images.push({ bytes: dataURLToBytes(cv.toDataURL('image/jpeg', 0.95)),
        filter: '/DCTDecode', w: cv.width, h: cv.height });
      lossless = false;
    }
  }

  const N = live.length;
  // object numbering: 1 catalog, 2 pages, then per page [page, image, content],
  // then info last
  const pageObj = (i) => 3 + i * 3;
  const imgObj = (i) => 4 + i * 3;
  const contentObj = (i) => 5 + i * 3;
  const infoObj = 3 + N * 3;

  const objs = new Array(infoObj);
  const kids = [];
  const pageBoxes = [];
  for (let i = 0; i < N; i++) {
    const im = images[i];
    const land = im.w >= im.h;
    const pw = land ? A4.h : A4.w;
    const ph = land ? A4.w : A4.h;
    const availW = pw - margin * 2, availH = ph - margin * 2;
    const k = Math.min(availW / im.w, availH / im.h);
    const dw = im.w * k, dh = im.h * k;
    const x = (pw - dw) / 2;
    const y = ph - margin - dh;              // top-aligned within the margin
    pageBoxes.push({ pw, ph });
    kids.push(`${pageObj(i)} 0 R`);
    const content = `q\n${dw.toFixed(2)} 0 0 ${dh.toFixed(2)} ${x.toFixed(2)} ${y.toFixed(2)} cm\n/Im0 Do\nQ\n`;
    objs[pageObj(i) - 1] = `<</Type/Page/Parent 2 0 R/MediaBox[0 0 ${pw.toFixed(2)} ${ph.toFixed(2)}]` +
      `/Resources<</XObject<</Im0 ${imgObj(i)} 0 R>>/ProcSet[/PDF/ImageC]>>/Contents ${contentObj(i)} 0 R>>`;
    objs[imgObj(i) - 1] = null;              // binary, assembled in the writer
    objs[contentObj(i) - 1] = `<</Length ${content.length}>>\nstream\n${content}endstream`;
  }
  objs[0] = `<</Type/Catalog/Pages 2 0 R>>`;
  objs[1] = `<</Type/Pages/Kids[${kids.join(' ')}]/Count ${N}>>`;
  objs[infoObj - 1] = `<</Title (${title.replace(/[()\\]/g, '')})/Producer (larval locomotor model)>>`;

  const parts = [];
  const offsets = [];
  let pos = 0;
  const push = (bytes) => { parts.push(bytes); pos += bytes.length; };
  push(enc('%PDF-1.4\n%\xE2\xE3\xCF\xD3\n'));
  for (let i = 0; i < objs.length; i++) {
    offsets[i + 1] = pos;
    const num = i + 1;
    const imgIndex = (num - 4) % 3 === 0 ? (num - 4) / 3 : -1;
    if (imgIndex >= 0 && imgIndex < N) {
      const im = images[imgIndex];
      const head = `${num} 0 obj\n<</Type/XObject/Subtype/Image/Width ${im.w}/Height ${im.h}` +
        `/ColorSpace/DeviceRGB/BitsPerComponent 8/Filter${im.filter}/Length ${im.bytes.length}>>\nstream\n`;
      push(enc(head)); push(im.bytes); push(enc('\nendstream\nendobj\n'));
    } else {
      push(enc(`${num} 0 obj\n${objs[i]}\nendobj\n`));
    }
  }
  const xrefPos = pos;
  let xref = `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i <= objs.length; i++) xref += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  xref += `trailer\n<</Size ${objs.length + 1}/Root 1 0 R/Info ${infoObj} 0 R>>\nstartxref\n${xrefPos}\n%%EOF\n`;
  push(enc(xref));

  return { blob: new Blob([concatBytes(parts)], { type: 'application/pdf' }), lossless, pages: N };
}

/** Stack several canvases vertically into one, so a multi-panel tab exports as
 *  the single figure the viewer is actually looking at. */
export function stackCanvases(list, { gap = 12, background = '#ffffff' } = {}) {
  const live = list.filter((c) => c && c.width && c.height);
  if (!live.length) return null;
  if (live.length === 1) return live[0];
  const scale = live.map((c) => c.width / (c.clientWidth || c.width));
  const s = Math.max(...scale);
  const cssW = Math.max(...live.map((c) => c.clientWidth || c.width));
  const cssH = live.reduce((a, c) => a + (c.clientHeight || c.height), 0) + gap * (live.length - 1);
  const out = document.createElement('canvas');
  out.width = Math.round(cssW * s); out.height = Math.round(cssH * s);
  const ctx = out.getContext('2d');
  ctx.fillStyle = background; ctx.fillRect(0, 0, out.width, out.height);
  let y = 0;
  for (const c of live) {
    const w = (c.clientWidth || c.width) * s, h = (c.clientHeight || c.height) * s;
    ctx.drawImage(c, 0, y, w, h);
    y += h + gap * s;
  }
  out._cssWidth = cssW; out._cssHeight = cssH;
  return out;
}

/**
 * Rasterise an inline <svg> (the documentation figures).
 * The SVG references CSS custom properties, which do not resolve once it is
 * detached from the document, so every var(--x) is substituted for its computed
 * value first. Without this the figure rasterises black-on-black.
 */
export function svgToCanvasURL(svg, { scale = 3 } = {}) {
  const clone = svg.cloneNode(true);
  const root = getComputedStyle(document.documentElement);
  const resolve = (v) => v.replace(/var\((--[a-zA-Z0-9-]+)\)/g,
    (_, name) => (root.getPropertyValue(name) || '').trim() || '#888');
  const walk = (el) => {
    for (const attr of ['fill', 'stroke', 'stop-color']) {
      const v = el.getAttribute && el.getAttribute(attr);
      if (v && v.includes('var(')) el.setAttribute(attr, resolve(v));
    }
    // currentColor has no meaning detached either
    const cc = getComputedStyle(svg).color || '#333';
    for (const attr of ['fill', 'stroke']) {
      if (el.getAttribute && el.getAttribute(attr) === 'currentColor') el.setAttribute(attr, cc);
    }
    for (const c of el.children || []) walk(c);
  };
  walk(clone);
  const vb = (clone.getAttribute('viewBox') || '0 0 600 400').split(/\s+/).map(Number);
  const w = vb[2], h = vb[3];
  clone.setAttribute('width', w); clone.setAttribute('height', h);
  clone.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
  const src = new XMLSerializer().serializeToString(clone);
  const url = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(src);
  return { url, w, h, scale };
}

export function rasterSVG({ url, w, h, scale }, background) {
  return new Promise((res, rej) => {
    const img = new Image();
    img.onload = () => {
      const cv = document.createElement('canvas');
      cv.width = Math.round(w * scale); cv.height = Math.round(h * scale);
      const ctx = cv.getContext('2d');
      ctx.fillStyle = background; ctx.fillRect(0, 0, cv.width, cv.height);
      ctx.drawImage(img, 0, 0, cv.width, cv.height);
      cv._cssWidth = w; cv._cssHeight = h;
      res(cv);
    };
    img.onerror = () => rej(new Error('could not rasterise the figure'));
    img.src = url;
  });
}

// ---------------------------------------------------------------------------
// Vector export
// ---------------------------------------------------------------------------

/**
 * Stack several recordings into one sheet, the vector counterpart of
 * stackCanvases: each panel keeps its own coordinates and is offset by
 * composing a translation into every op's matrix.
 */
export function stackRecordings(list, { gap = 12 } = {}) {
  const live = list.filter((r) => r && r.ops && r.w && r.h);
  if (!live.length) return null;
  const w = Math.max(...live.map((r) => r.w));
  let h = 0;
  const ops = [];
  for (const r of live) {
    const dx = Math.round((w - r.w) / 2), dy = h;
    for (const op of r.ops) {
      // "op's own matrix, then the panel shift" — the panel moves as a whole,
      // so the translation composes on the OUTSIDE of whatever the drawing
      // code had set.
      const m = op.m || [1, 0, 0, 1, 0, 0];
      ops.push({ ...op, m: [m[0], m[1], m[2], m[3], m[4] + dx, m[5] + dy] });
    }
    h += r.h + gap;
  }
  return { w, h: Math.max(1, h - gap), ops };
}

const f2 = (n) => (Math.abs(n) < 1e-4 ? '0' : Number(n).toFixed(3).replace(/\.?0+$/, ''));

/** A PDF literal string, with the escapes the syntax requires. */
function pdfString(codes) {
  let out = '';
  for (const c of codes) {
    if (c === 0x28) out += '\\(';
    else if (c === 0x29) out += '\\)';
    else if (c === 0x5c) out += '\\\\';
    else if (c < 32 || c > 126) out += `\\${c.toString(8).padStart(3, '0')}`;
    else out += String.fromCharCode(c);
  }
  return out;
}

const FONT_SLOT = {
  Helvetica: 'F1', 'Helvetica-Bold': 'F2', 'Helvetica-Oblique': 'F3',
  'Helvetica-BoldOblique': 'F4', Courier: 'F5', 'Courier-Bold': 'F6',
  'Courier-Oblique': 'F7', 'Courier-BoldOblique': 'F8', Symbol: 'F9',
};

/**
 * One recorded sheet as a PDF content stream.
 *
 * The whole sheet is drawn inside a single transform that maps canvas space
 * (y down, origin top-left) onto the page (y up, origin bottom-left), so every
 * recorded coordinate goes out exactly as the drawing code computed it and
 * nothing has to be converted twice. Text carries its own flip in the text
 * matrix, which cancels the outer one and leaves the glyphs upright — the
 * standard way to put canvas text into PDF without mirroring it.
 */
function sheetContent(sheet, { k, x0, yTop, alphaIds, images, background }) {
  const out = [];
  const o = (s) => out.push(s);
  o('q');
  o(`${f2(k)} 0 0 ${f2(-k)} ${f2(x0)} ${f2(yTop)} cm`);
  if (background) {
    const bg = parseColour(background);
    if (bg) o(`${f2(bg.r)} ${f2(bg.g)} ${f2(bg.b)} rg 0 0 ${f2(sheet.w)} ${f2(sheet.h)} re f`);
  }

  let curAlpha = 1;
  for (const op of sheet.ops) {
    const m = op.m || [1, 0, 0, 1, 0, 0];
    const a = op.alpha === undefined ? 1 : op.alpha;
    o('q');
    if (a !== curAlpha) { /* set inside q so Q restores it */ }
    if (a !== 1 && alphaIds.has(a)) o(`/${alphaIds.get(a)} gs`);
    o(`${f2(m[0])} ${f2(m[1])} ${f2(m[2])} ${f2(m[3])} ${f2(m[4])} ${f2(m[5])} cm`);

    if (op.t === 'image' || op.t === 'canvasImage') {
      const idx = images.indexOf(op);
      if (idx >= 0) {
        o(`${f2(op.w)} 0 0 ${f2(-op.h)} ${f2(op.x)} ${f2(op.y + op.h)} cm`);
        o(`/Im${idx} Do`);
      }
      o('Q');
      continue;
    }

    const paint = op.mode === 'f' ? op.fill : op.stroke;
    const col = parseColour(paint) || { r: 0, g: 0, b: 0, a: 1 };
    if (op.mode === 'f') o(`${f2(col.r)} ${f2(col.g)} ${f2(col.b)} rg`);
    else {
      o(`${f2(col.r)} ${f2(col.g)} ${f2(col.b)} RG`);
      o(`${f2(op.lineWidth || 1)} w`);
      o(`${op.lineJoin === 'round' ? 1 : op.lineJoin === 'bevel' ? 2 : 0} j`);
      if (op.dash && op.dash.length) o(`[${op.dash.map(f2).join(' ')}] 0 d`);
    }

    if (op.t === 'rect') {
      o(`${f2(op.x)} ${f2(op.y)} ${f2(op.w)} ${f2(op.h)} re ${op.mode === 'f' ? 'f' : 'S'}`);
    } else if (op.t === 'path') {
      for (const seg of op.d) {
        if (seg[0] === 'M') o(`${f2(seg[1])} ${f2(seg[2])} m`);
        else if (seg[0] === 'L') o(`${f2(seg[1])} ${f2(seg[2])} l`);
        else if (seg[0] === 'C') {
          o(`${f2(seg[1])} ${f2(seg[2])} ${f2(seg[3])} ${f2(seg[4])} ${f2(seg[5])} ${f2(seg[6])} c`);
        } else if (seg[0] === 'Z') o('h');
      }
      o(op.mode === 'f' ? 'f' : 'S');
    } else if (op.t === 'text') {
      const fi = parseFont(op.font);
      const base = baseFontName(fi);
      // Placed from the width measured with the SCREEN font, so a label sits
      // where the figure put it even though it is drawn in Helvetica.
      let x = op.x + alignShift(op.align, op.width);
      const y = op.y + baselineShift(op.baseline, fi.size);
      o('BT');
      for (const run of textRuns(op.text)) {
        const slot = FONT_SLOT[run.symbol ? 'Symbol' : base];
        o(`/${slot} ${f2(fi.size)} Tf`);
        if (op.mode === 's') { o('1 Tr'); o(`${f2(op.lineWidth || 1)} w`); } else o('0 Tr');
        o(`1 0 0 -1 ${f2(x)} ${f2(y)} Tm`);
        o(`(${pdfString(run.codes)}) Tj`);
        x += measureWith(op.font, run.text);
      }
      o('ET');
    }
    o('Q');
  }
  o('Q');
  return `${out.join('\n')}\n`;
}

/**
 * Multi-page A4 PDF in which the figures are VECTORS, not pictures of figures.
 *
 * Sheets, margins and the per-sheet orientation work exactly as in the raster
 * export above; what differs is what lands on the page. Every rule, bar, dot
 * and label arrives as an object a drawing program can select, recolour,
 * move or retype, and the file stays sharp at any zoom.
 *
 * The one deliberate compromise is the typeface. Text is drawn in the PDF base
 * fonts, which every reader has, rather than embedding the page's own font
 * programs. Letterforms therefore differ slightly from the screen; positions
 * do not, because each run is placed from the width it measured with the
 * screen font. Where the exact typeface matters more than the convenience of
 * one file, the SVG export keeps the family names instead.
 *
 * Any genuinely raster element — the kymograph is the only one — is embedded
 * as a placed image, which is what it is.
 */
export async function recordingsToA4PDF(sheets, { title = 'figures', margin = 36,
  background = '#ffffff', fit = 'a4', vAlign = 'top' } = {}) {
  const live = sheets.filter((s) => s && s.ops && s.ops.length);
  if (!live.length) throw new Error('nothing to export');

  // Alpha values and raster ops, gathered first so the object table can be
  // laid out in one pass as the raster writer above does.
  const alphas = new Set();
  const images = [];
  for (const sh of live) {
    for (const op of sh.ops) {
      const a = op.alpha === undefined ? 1 : op.alpha;
      if (a !== 1) alphas.add(a);
      if (op.t === 'image' || op.t === 'canvasImage') images.push(op);
    }
  }
  const alphaIds = new Map([...alphas].map((a, i) => [a, `GS${i}`]));

  const imgData = [];
  for (const op of images) {
    let rgb, w, h;
    if (op.t === 'image') {
      w = op.img.width; h = op.img.height;
      const d = op.img.data;
      rgb = new Uint8Array(w * h * 3);
      for (let i = 0, j = 0; i < w * h; i++) {
        const q = i * 4, al = d[q + 3] / 255;
        rgb[j++] = Math.round(d[q] * al + 255 * (1 - al));
        rgb[j++] = Math.round(d[q + 1] * al + 255 * (1 - al));
        rgb[j++] = Math.round(d[q + 2] * al + 255 * (1 - al));
      }
    } else {
      w = op.src.width; h = op.src.height;
      rgb = rgbFromCanvas(op.src);
    }
    const flate = await deflateBytes(rgb);
    imgData.push(flate
      ? { bytes: flate, filter: '/FlateDecode', w, h }
      : { bytes: rgb, filter: '', w, h });
  }

  const N = live.length;
  const FONTS = Object.keys(FONT_SLOT);
  // 1 catalog, 2 pages, then page+content per sheet, then fonts, gstates,
  // images, info.
  const pageObj = (i) => 3 + i * 2;
  const contentObj = (i) => 4 + i * 2;
  const fontObj = (i) => 3 + N * 2 + i;
  const gsObj = (i) => 3 + N * 2 + FONTS.length + i;
  const imgObj = (i) => 3 + N * 2 + FONTS.length + alphaIds.size + i;
  const infoObj = 3 + N * 2 + FONTS.length + alphaIds.size + imgData.length;

  const fontRes = FONTS.map((f, i) => `/${FONT_SLOT[f]} ${fontObj(i)} 0 R`).join(' ');
  const gsRes = [...alphaIds.values()].map((id, i) => `/${id} ${gsObj(i)} 0 R`).join(' ');

  const objs = new Array(infoObj);
  const kids = [];
  const contents = [];
  for (let i = 0; i < N; i++) {
    const sh = live[i];
    /*
     * 'tight' gives a page cut to the figure, which is what a single panel
     * dropped into a slide or a manuscript wants; 'a4' gives a sheet someone
     * can print and circulate. Neither is right for both, so the caller says.
     */
    const tight = fit === 'tight';
    const land = sh.w >= sh.h;
    const pw = tight ? sh.w * PT_PER_PX : (land ? A4.h : A4.w);
    const ph = tight ? sh.h * PT_PER_PX : (land ? A4.w : A4.h);
    const pad = tight ? 0 : margin;
    const k = Math.min((pw - pad * 2) / sh.w, (ph - pad * 2) / sh.h);
    const dw = sh.w * k, dh = sh.h * k;
    const x0 = (pw - dw) / 2;
    /*
     * Top by default, which keeps panels starting at the same place on every
     * sheet of a multi-sheet document. A single wide figure on its own page is
     * the case where that leaves half the paper blank and centring reads
     * better, so the caller chooses.
     */
    const yTop = vAlign === 'center' ? ph - (ph - dh) / 2 : ph - pad;
    const own = images.filter((op) => sh.ops.includes(op));
    const content = sheetContent(sh, { k, x0, yTop, alphaIds, images, background });
    contents.push(content);
    const imgRes = own.length
      ? `/XObject<<${own.map((op) => `/Im${images.indexOf(op)} ${imgObj(images.indexOf(op))} 0 R`).join('')}>>`
      : '';
    kids.push(`${pageObj(i)} 0 R`);
    objs[pageObj(i) - 1] = `<</Type/Page/Parent 2 0 R/MediaBox[0 0 ${pw.toFixed(2)} ${ph.toFixed(2)}]`
      + `/Resources<</Font<<${fontRes}>>${gsRes ? `/ExtGState<<${gsRes}>>` : ''}${imgRes}`
      + `/ProcSet[/PDF/Text/ImageC]>>/Contents ${contentObj(i)} 0 R>>`;
    objs[contentObj(i) - 1] = `<</Length ${content.length}>>\nstream\n${content}endstream`;
  }
  objs[0] = `<</Type/Catalog/Pages 2 0 R>>`;
  objs[1] = `<</Type/Pages/Kids[${kids.join(' ')}]/Count ${N}>>`;
  FONTS.forEach((f, i) => {
    objs[fontObj(i) - 1] = `<</Type/Font/Subtype/Type1/BaseFont/${f}`
      + `${f === 'Symbol' ? '' : '/Encoding/WinAnsiEncoding'}>>`;
  });
  [...alphaIds.keys()].forEach((a, i) => {
    objs[gsObj(i) - 1] = `<</Type/ExtGState/ca ${f2(a)}/CA ${f2(a)}>>`;
  });
  imgData.forEach((_, i) => { objs[imgObj(i) - 1] = null; });
  objs[infoObj - 1] = `<</Title (${title.replace(/[()\\]/g, '')})/Producer (larval locomotor model)>>`;

  const parts = [];
  const offsets = [];
  let pos = 0;
  const push = (bytes) => { parts.push(bytes); pos += bytes.length; };
  push(enc('%PDF-1.4\n%\xE2\xE3\xCF\xD3\n'));
  for (let i = 0; i < objs.length; i++) {
    offsets[i + 1] = pos;
    const num = i + 1;
    const ii = imgData.findIndex((_, j) => imgObj(j) === num);
    if (ii >= 0) {
      const im = imgData[ii];
      const head = `${num} 0 obj\n<</Type/XObject/Subtype/Image/Width ${im.w}/Height ${im.h}`
        + `/ColorSpace/DeviceRGB/BitsPerComponent 8`
        + `${im.filter ? `/Filter${im.filter}` : ''}/Length ${im.bytes.length}>>\nstream\n`;
      push(enc(head)); push(im.bytes); push(enc('\nendstream\nendobj\n'));
    } else {
      push(enc(`${num} 0 obj\n${objs[i]}\nendobj\n`));
    }
  }
  const xrefPos = pos;
  let xref = `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i <= objs.length; i++) xref += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  xref += `trailer\n<</Size ${objs.length + 1}/Root 1 0 R/Info ${infoObj} 0 R>>\nstartxref\n${xrefPos}\n%%EOF\n`;
  push(enc(xref));

  return { blob: new Blob([concatBytes(parts)], { type: 'application/pdf' }), vector: true, pages: N };
}
