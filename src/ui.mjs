/**
 * ui.mjs — controls, analysis run, plotting and export for the page.
 *
 * Everything runs on the main thread rather than in a Web Worker: a
 * single-file page must build its Worker from a blob URL, and those are
 * blocked on file:// in Chrome, so the emailed-attachment case would fail
 * exactly where it matters most — on a colleague's machine, with no server
 * and no install.
 */

import {
  drawEventRaster, drawTransition, drawTracesWithEvents,
  drawComposition, drawBars, drawSplitBars,
  drawStacked100, criterionColours, cssVar,
  setCaptureHook,
  drawSegmentPanels, drawMethods, drawTables, drawPeakInspector,
} from './plot.mjs';
import { canvasToPDF, canvasesToA4PDF, stackCanvases, svgToCanvasURL, rasterSVG,
  recordingsToA4PDF, stackRecordings } from './exportfig.mjs';
import { VecCtx } from './vector.mjs';
import {
  analyseMatrix, transitionMatrix, parseCSV, eventsToCSV,
  COMPOSITION_PARAMS, SCHEMES, countsByType, transitionMatrixPooled,
  NON_EXCLUSIVE_TYPES,
  DEFAULT_PARAMS,
  ASYM_REASONS, ASYM_REASON_HELP, prominenceBursts, normaliseTrace,
  asymReasonTable,
  COMPOSITION_TYPES,
  COMPOSITION_COLOUR,
} from './events.mjs';
import { segPosition } from './netbuilder.mjs';

const $ = (id) => document.getElementById(id);
const el = (tag, attrs = {}, html = '') => {
  const e = document.createElement(tag);
  Object.entries(attrs).forEach(([k, v]) => {
    if (k === 'class') e.className = v; else e.setAttribute(k, v);
  });
  if (html) e.innerHTML = html;
  return e;
};

// ------------------------------------------------------------------ state
function row(label, ctl, hint) {
  const r = el('div', { class: 'row' });
  r.appendChild(el('label', { class: 'lab' }, label));
  const c = el('div', { class: 'ctl' }); c.appendChild(ctl); r.appendChild(c);
  if (hint) r.title = hint.replace(/<[^>]+>/g, '');
  return r;
}
function rowPair(label, a, b) {
  const r = el('div', { class: 'row' });
  r.appendChild(el('label', { class: 'lab' }, label));
  const c = el('div', { class: 'ctl' }); c.appendChild(a); c.appendChild(b); r.appendChild(c);
  return r;
}
function num(id, min, max, step) {
  return el('input', { type: 'number', id, min: String(min), max: String(max), step: String(step) });
}
function numRaw(id) { return el('input', { type: 'number', id, step: 'any' }); }
function select(id, opts) {
  const s = el('select', { id });
  opts.forEach(([v, l]) => s.appendChild(el('option', { value: v }, l)));
  return s;
}
function check(id, label) {
  const d = el('div', { class: 'check' });
  d.appendChild(el('input', { type: 'checkbox', id }));
  d.appendChild(el('label', { for: id }, label));
  return d;
}
function checkInline(id, label) {
  const d = el('span', { class: 'check', style: 'margin:0 10px 0 0' });
  d.appendChild(el('input', { type: 'checkbox', id }));
  d.appendChild(el('label', { for: id }, label));
  return d;
}

// ------------------------------------------------------- state <-> inputs
function download(name, blob) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name;
  document.body.appendChild(a); a.click();
  setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 0);
}

function stamp() {
  const d = new Date();
  const p = (x) => String(x).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

/**
 * CSV layout: one row per sample, `time_s` first, then one column per
 * cell/segment/side as `CELL_SEG_SIDE` (e.g. MNL_A4_L). Long format is
 * available via the checkbox for tools that expect tidy data.
 */
function paneCanvases(pane) {
  return [...(pane ? pane.querySelectorAll('canvas') : [])].filter((c) => c.width && c.height);
}

async function exportFigure(fmt, opts = {}) {
  const pane = opts.pane || document.querySelector('.pane.active');
  let cv = opts.canvas || null;
  let name = opts.name || (pane ? pane.id.replace('pane-', '') : 'figure');
  if (!cv) {
    const list = paneCanvases(pane);
    if (!list.length) { $('status').textContent = 'no figure on this tab to export'; return; }
    cv = stackCanvases(list, { background: cssVar('--surface-1') || '#fff' });
  }
  if (!cv) { $('status').textContent = 'no figure on this tab to export'; return; }
  const file = `larval_${name}_${stamp()}`;
  if (fmt === 'png') {
    cv.toBlob((b) => download(`${file}.png`, b));
    $('status').textContent = `exported ${file}.png`;
    return;
  }

  // Vector first, raster as the fallback — see exportEventsPDF.
  if (!opts.canvas) {
    try {
      const all = paneCanvases(pane).map((c) => c.id).filter(Boolean);
      /*
       * `sheets` splits the pane across pages instead of stacking it onto one.
       * Figures and tables on a single A4 shrink both until neither can be
       * read, and a sheet that cannot be read is not a smaller version of the
       * figure — it is a different and useless one.
       */
      const groups = opts.sheets
        ? opts.sheets.map((g) => g.filter((id) => all.includes(id))).filter((g) => g.length)
        : [all];
      const redraw = paneRedraw(pane);
      if (redraw && groups.length) {
        const sheets = captureFigures(groups, redraw,
          { width: opts.captureWidth || 0, layout: opts.exportLayout || null })
          .map((sh) => stackRecordings(sh)).filter(Boolean);
        if (sheets.length) {
          const { blob } = await recordingsToA4PDF(sheets, {
            /*
             * 'tight' cuts the page to the figure, which is what a single
             * panel dropped into a slide or a manuscript wants. A sheet of
             * panels meant to be printed and read wants A4, so the caller
             * says which — the figure cannot tell from its own contents.
             */
            title: `${name} — larval locomotor model`, fit: opts.a4 ? 'a4' : 'tight',
            vAlign: opts.a4 ? 'center' : 'top',
            background: cssVar('--surface-1') || '#fff',
          });
          download(`${file}.pdf`, blob);
          $('status').textContent = `exported ${file}.pdf — ${sheets.length} `
            + `sheet${sheets.length === 1 ? '' : 's'}, editable vectors`;
          return;
        }
      }
    } catch (e) {
      console.error('vector export failed, falling back to raster', e);
    }
  }

  try {
    const { blob, lossless } = await canvasToPDF(cv, {
      title: `${name} — larval locomotor model`,
      cssWidth: cv._cssWidth, cssHeight: cv._cssHeight,
    });
    download(`${file}.pdf`, blob);
    $('status').textContent = `exported ${file}.pdf` +
      (lossless ? '' : ' (JPEG-compressed — this browser has no CompressionStream)');
  } catch (e) {
    $('status').textContent = `PDF export failed: ${e.message}`;
    console.error(e);
  }
}


/**
 * A methods section written from the settings that were actually used.
 *
 * Every sentence is derived from the live parameters. Nothing here is a fixed
 * string describing what the page "normally" does, because the first time
 * someone changed a setting that string would start lying — and a methods
 * section is the one piece of text where being quietly wrong is worst.
 *
 * The parity claims in particular are COMPUTED. The calcium pipeline
 * reproduces the lab's Python only under a particular combination; switch the
 * noise estimator, the amplitude baseline or the units and it no longer does,
 * so the text works out which departures apply and names them rather than
 * carrying a claim that was true when it was written.
 */
function buildMethodsBlocks(a) {
  const P = (a && a.params) || DEFAULT_PARAMS;
  const n = (x, d = 2) => (Number.isFinite(x) ? String(Number(x.toFixed(d))) : '—');
  const nRec = evRecs.length || 1;
  const segs = (a && a.segNames) || [];
  const fps = (a && a.fps) || Number($('ev-fps').value) || 5;
  const frames = a && a.t ? a.t.length : 0;
  const dff = !!(a && a.dff);
  const pctUnits = !!(a && a.dffPercent);
  const dffWin = Number($('ev-dffwin').value) || 60;
  const recS = frames && fps ? frames / fps : 0;
  const globalF0 = dffWin >= recS && recS > 0;
  const unit = dff ? (pctUnits ? 'per cent ΔF/F₀' : 'ΔF/F₀') : 'raw ROI intensity';

  // Smoothing width stated in frames whatever unit it was entered in, since
  // that is the number a reader can reproduce.
  const sigFrames = P.gaussOn
    ? (P.sigmaUnit === 'frames' ? P.gaussSigma
      : P.sigmaUnit === 'seconds' ? P.gaussSigma * fps
        : (P.gaussSigma / 1000) * (frames || 1))
    : 0;
  const noiseName = P.noiseEst === 'mad' ? '1.4826 × median absolute deviation' : 'standard deviation';
  const promMult = (P.sensitivity || 10) / 20;
  const localBase = P.baselineMode === 'local';
  const net = P.chainer === 'network';
  const excluded = [...asymExcludedSet()];

  // Which departures from the lab's Python apply, worked out rather than
  // assumed. An empty list is itself a statement worth printing.
  const departures = [];
  if (P.noiseEst === 'mad') departures.push('the prominence threshold is built on a robust (MAD) noise estimate rather than the standard deviation');
  if (localBase) departures.push('amplitudes are measured from each event’s own foot rather than from the 2nd percentile of the whole trace');
  if (dff) departures.push(`traces were converted to ${unit} before analysis`);
  if (Number.isFinite(P.asymRescue) && P.asymRescue < 1) departures.push(`contralateral maxima down to ${n(P.asymRescue)} of the detection threshold were accepted as weak partners`);
  if (!P.alsOn) departures.push('asymmetric-least-squares drift removal was not applied');

  const blocks = [];
  blocks.push({ kind: 'note', text: 'Generated from the settings in use when this report was exported. It is a draft: check every value against your own record before submission, and delete anything your experiment did not do.' });

  blocks.push({ kind: 'h', text: 'Acquisition and import' });
  blocks.push({ kind: 'p', text: `${nRec} recording${nRec === 1 ? '' : 's'} of ${segs.length} segment${segs.length === 1 ? '' : 's'} (${segs.join(', ')}), left and right regions of interest, were analysed at ${n(fps, 3)} frames per second${recS ? ` (${n(recS, 0)} s per recording)` : ''}.` });
  blocks.push({ kind: 'p', text: dff
    ? `Fluorescence was expressed as ΔF/F₀${pctUnits ? ' in per cent' : ''}, with F₀ taken as the 10th percentile of ${globalF0 ? 'the whole trace' : `a ${n(dffWin, 0)} s rolling window`}. ${globalF0 ? 'A whole-trace baseline was used so that amplitudes remain comparable between segments; a rolling window adapts to each trace’s own activity and would partly cancel a gradient along the body.' : 'A rolling window corrects for bleaching, at the cost of compressing differences in activity level between segments.'}`
    : 'Analysis was performed on raw region-of-interest intensity. Amplitudes are therefore in camera units and are not directly comparable between segments, whose resting brightness differs.' });

  blocks.push({ kind: 'h', text: 'Preprocessing and peak detection' });
  blocks.push({ kind: 'p', text: `${P.gaussOn ? `Traces were smoothed with a Gaussian kernel of σ = ${n(sigFrames, 2)} frames (${n(sigFrames / fps, 2)} s). ` : 'No smoothing was applied. '}${P.alsOn ? `Slow drift was removed by asymmetric least squares (λ = ${P.alsLam}, p = ${P.alsP}, ${P.alsIters} iterations). ` : 'Drift was not removed. '}Peaks were detected on the resulting trace with a prominence threshold of ${n(promMult, 2)} × the ${noiseName} of that trace, computed per trace and so per segment and side. Segments whose signal range fell below ${n(P.minRange, 3)} were treated as silent and excluded.` });

  blocks.push({ kind: 'h', text: 'Peak measurement' });
  blocks.push({ kind: 'p', text: `Amplitude was measured as the value at the maximum minus ${localBase ? 'a local baseline, taken as the 25th percentile of a 0.4 s window centred on the trough preceding the peak' : 'the 2nd percentile of the whole trace'}. Onset and offset were the 30 per cent crossings either side of the maximum, bounded by the minima between neighbouring peaks. Rise and decay times therefore span 30–100 per cent of the transient, duration is the width at 30 per cent of peak height, and rise and fall rates divide the 30–100 per cent amplitude by the corresponding time. A peak whose signal had not returned to the 30 per cent level before the following event was flagged truncated and excluded from duration, decay and fall-rate statistics.` });
  if (localBase) blocks.push({ kind: 'p', text: 'The first peak of each trace has no preceding trough and retains the whole-trace baseline.' });

  blocks.push({ kind: 'h', text: 'Event grouping' });
  blocks.push({ kind: 'p', text: net
    ? `Peaks were assembled into events as connected components of a graph in which peaks in adjacent segments on the same side were linked when separated by no more than ${n(P.propTol)} s, and left and right peaks within a segment were linked when separated by no more than ${n(P.symTol)} s. Components shorter than ${n(P.burstDuration ?? 1)} s were not classified as propagations. Components were then labelled by the direction and extent of their constituent links.`
    : `Peaks were chained into events across segments on burst onset, with a maximum onset lag of ${n(P.maxLag)} s between adjacent segments.` });

  /*
   * The classification rules, written out rather than named.
   *
   * "Ten classes, direction x extent" tells a reader nothing they can check or
   * reproduce. The conditions are what the page actually applies, and they are
   * worth stating in full because several of them interact: a component can
   * satisfy the direction test and still be called a burst for failing the
   * duration one.
   */
  blocks.push({ kind: 'h', text: 'Event classification' });
  if (net) {
    blocks.push({ kind: 'p', text: `Each component was labelled from three `
      + `properties: the DIRECTION of its propagation links (forward where more `
      + `links ran anteriorly than posteriorly, backward where more ran `
      + `posteriorly, concurrent where the two were equal); its EXTENT, as the `
      + `most anterior and most posterior segments it reached; and its `
      + `DURATION, the time from its first peak to its last.` });
    blocks.push({ kind: 'p', text: `A component qualified as a travelling wave `
      + `only if all four of the following held: its extreme segments matched a `
      + `whole-animal route (posterior A5\u2013A8 to anterior A1\u2013T1 for `
      + `forward, the reverse for backward); its propagation links agreed on a `
      + `direction; those links outnumbered the concurrent ones; and it lasted `
      + `longer than ${n(P.burstDuration ?? 1)} s. Failing any of them, a `
      + `component spanning that route was called a full burst \u2014 `
      + `synchronous activity across the animal rather than a wave crossing it.` });
    blocks.push({ kind: 'p', text: `Components not spanning the whole animal `
      + `were assigned by which half they occupied, split at A4: those confined `
      + `to A4 and posterior, and those confined to A4 and anterior. Within `
      + `each half the same direction and duration tests applied, giving a `
      + `forward or backward propagation where they were met and a burst where `
      + `they were not. A component meeting none of these descriptions was left `
      + `unclassified.` });
  blocks.push({ kind: 'p', text: `A component confined to a SINGLE segment was `
    + `not classified as an event at all. Spanning no second segment it `
    + `supports no claim about direction or extent, so such components were `
    + `counted separately as single-segment activity, divided into those with `
    + `one side present and those with both. They are reported in the counts `
    + `table and excluded from event rates and from the asymmetry denominator.` });
    if (evScheme === 'fine') {
      blocks.push({ kind: 'p', text: `Counts are reported under the ten-class `
        + `scheme, which keeps those labels separate: forward and backward `
        + `propagation, anterior and posterior propagation each in both `
        + `directions, full burst, anterior burst, posterior burst, and `
        + `unclassified. Asymmetry is reported alongside them and is not `
        + `mutually exclusive with them, being measured from the left\u2013right `
        + `difference within an event rather than from its route.` });
    } else {
      blocks.push({ kind: 'p', text: `Counts are reported under the five-class `
        + `scheme, which pools the directional labels into waves, bursts and `
        + `asymmetry. The same events underlie both schemes; only the labelling `
        + `differs, and nothing is re-detected when it is changed.` });
    }
  } else {
    blocks.push({ kind: 'p', text: `Chains were labelled by the slope of burst `
      + `onset against segment position: a chain counted as propagating when `
      + `onset advanced by more than ${n(COMPOSITION_PARAMS.propSlope, 2)} s per `
      + `segment and the fit to segment index reached an R\u00b2 of `
      + `${n(COMPOSITION_PARAMS.propR2, 2)}, and as synchronous otherwise. `
      + `Direction followed the sign of the slope, and extent followed the `
      + `segments the chain covered.` });
  }

  blocks.push({ kind: 'h', text: 'Bilateral asymmetry' });
  blocks.push({ kind: 'p', text: `An event was counted asymmetric if any of the following applied within ${P.asymSegMax ? `segment ${String(P.asymSegMax).toUpperCase()} and anterior of it` : 'any segment'}: a segment active on one side only; an interhemispheric onset difference exceeding ${n(P.asymLag)} s; a peak amplitude difference exceeding ${n(P.asymAmp)} of the larger side; or a difference of at least ${P.asymExtent} segments in how far the two sides reached. The criteria are independent and a single event may meet several, so criterion counts are reported as firings rather than as a share of events.${excluded.length ? ` Events classified as ${excluded.join(', ')} were excluded from the asymmetry analysis and removed from its denominator.` : ''}` });

  blocks.push({ kind: 'h', text: 'Statistics' });
  blocks.push({ kind: 'p', text: 'The recording was the unit of analysis throughout: peaks within one preparation are not independent, so per-recording medians were compared rather than pooled peaks. Paired comparisons used the exact Wilcoxon signed-rank test by enumeration of sign assignments; gradients along the body were tested as Spearman correlations computed within each recording and then tested against zero. With n paired recordings no exact two-sided p can fall below 2/2^n, which is the floor on significance for a set of this size.' });

  blocks.push({ kind: 'h', text: 'Relationship to the laboratory Python pipeline' });
  blocks.push({ kind: 'p', text: departures.length
    ? `The following settings depart from that pipeline, so results are not directly comparable with it: ${departures.join('; ')}.`
    : 'Detection and measurement reproduce the laboratory’s Python pipeline: the same smoothing, the same drift removal, a prominence threshold of the same multiple of the trace standard deviation, and the same whole-trace percentile baseline with 30 per cent crossings.' });

  /*
   * The dataset's own numbers, kept in their own section so they can be moved
   * or dropped: they describe this set of recordings under these settings, not
   * the method, and they go stale the moment either changes.
   */
  const tags = (a && a.peakTags) || [];
  const withM = tags.filter((g) => g.m);
  const truncN = withM.filter((g) => g.m.truncated).length;
  const evN = (a && a.fineEvents ? a.fineEvents.length : (a && a.events ? a.events.length : 0));
  if (withM.length) {
    blocks.push({ kind: 'h', text: 'This dataset' });
    blocks.push({ kind: 'p', text: `In the recording shown, ${withM.length} peaks were measured and `
      + `${evN} events classified. ${truncN} of ${withM.length} peaks `
      + `(${Math.round(100 * truncN / withM.length)} per cent) were flagged truncated and are `
      + `excluded from duration, decay and fall-rate statistics.` });
  }

  blocks.push({ kind: 'h', text: 'Parameters' });
  blocks.push({ kind: 'kv', rows: [
    ['frame rate', `${n(fps, 3)} fps`],
    ['units', unit],
    ...(dff ? [['F\u2080 window', globalF0 ? 'whole trace' : `${n(dffWin, 0)} s rolling`]] : []),
    /*
     * Both the resolved width and the setting that produced it.
     *
     * Under the 'relative' unit the control holds a thousandth of the
     * recording length, so the resolved figure cannot be typed back in: the
     * same 0.2 gives 0.26 frames on a 1300-frame recording and 0.81 on a
     * 4060-frame one. A table meant for reproducing an analysis has to carry
     * what was entered, not only what it came to.
     */
    ['Gaussian \u03c3', P.gaussOn
      ? `${n(sigFrames, 2)} frames  (entered ${n(P.gaussSigma, 3)}, `
        + `${P.sigmaUnit || 'relative'})`
      : 'off'],
    ['ALS drift', P.alsOn ? `\u03bb=${P.alsLam}, p=${P.alsP}, ${P.alsIters} iterations` : 'off'],
    ['noise estimate', P.noiseEst === 'mad' ? 'MAD (robust)' : 'standard deviation'],
    ['prominence', `${n(promMult, 2)} \u00d7 \u03c3 of each trace`],
    ['minRange', n(P.minRange, 3)],
    ['amplitude baseline', localBase ? 'local (event foot)' : 'global (2nd percentile)'],
    ['onset / offset', '30 per cent crossings'],
    ['grouping', 'network components'],
    ['propTol', `${n(P.propTol)} s`],
    ['symTol', `${n(P.symTol)} s`],
    ['burst <', `${n(P.burstDuration ?? 1)} s`],
    ['asymLag', `${n(P.asymLag)} s`],
    ['asymAmp', `${n(P.asymAmp)} \u00d7 larger side`],
    ['asymExtent', `${P.asymExtent} segments`],
    ['asymRescue', Number.isFinite(P.asymRescue) && P.asymRescue < 1
      ? `${n(P.asymRescue)} \u00d7 threshold` : 'off'],
    ['asym segments', P.asymSegMax ? `${String(P.asymSegMax).toUpperCase()} and anterior` : 'all'],
    ...(excluded.length ? [['classes excluded', excluded.join(', ')]] : []),
  ] });

  return blocks;
}

/**
 * One PDF holding every loaded recording, then the group.
 *
 * The single-figure export captures what is on screen, which is one recording.
 * This walks the whole set: each recording is selected, re-analysed under the
 * CURRENT parameters and captured, and the group figures follow at the end. So
 * the document answers "what does this set look like, recording by recording,
 * and what do they come to together" in the order someone reads it.
 *
 * Re-analysing is the slow part and cannot be skipped — the trace figure needs
 * the matrices, not the per-recording summary the group tables are built from.
 * The loop yields between recordings so the status line paints; without that
 * the page simply freezes for the whole run with no sign it is working.
 */
async function exportEventsReport() {
  if (!evRecs.length) { $('status').textContent = 'no recordings loaded'; return; }
  const bg = cssVar('--surface-1') || '#ffffff';
  const pick = (ids) => ids.map((id) => $(id)).filter((c) => c && c.width && c.height);
  const keepIdx = evRecIdx;
  const pages = [];
  const yieldToPaint = () => new Promise((r) => setTimeout(r, 16));
  try {
    for (let i = 0; i < evRecs.length; i++) {
      $('status').textContent = `building report — analysing recording ${i + 1} `
        + `of ${evRecs.length}\u2026`;
      await yieldToPaint();
      evRecIdx = i;
      const sel = $('ev-rec'); if (sel) sel.value = String(i);
      runEvents();
      await yieldToPaint();
      /*
       * Per recording: the traces first, then what was measured in it. The
       * group sheets are left out of this pass — they do not change with the
       * selection, so capturing them eight times would put eight identical
       * copies in the document.
       */
      /*
       * Only what actually differs between recordings.
       *
       * The composition figure already draws every recording side by side
       * with the group bar, so capturing it once per recording put eight
       * identical sheets in the document. Same for the transition matrix when
       * its scope is set to pool. Both move to the group pass at the end,
       * where one copy is the right number.
       */
      const groups = [
        pick(['cv-ev']),
        pick(['cv-ev-symsplit', 'cv-ev-asymtype', 'cv-ev-asymseg']),
        ...(evTrScope === 'all' ? [] : [pick(['cv-ev-tr'])]),
        // This recording's numbers, right behind this recording's figures.
        pick(['cv-ev-tables-rec']),
      ].filter((g) => g.length);
      if (!groups.length) continue;
      const rec = captureFigures(groups.map((g) => g.map((c) => c.id)), renderEvents);
      for (const sh of rec) { const pg = stackRecordings(sh); if (pg) pages.push(pg); }
    }
    // The group, once, at the end.
    $('status').textContent = 'building report \u2014 group figures\u2026';
    await yieldToPaint();
    const gGroups = [
      // Drawn once: these cover the whole set whatever recording is selected.
      pick(['cv-ev-comp']),
      ...(evTrScope === 'all' ? [pick(['cv-ev-tr'])] : []),
      pick(['cv-ev-asymcomp-all', 'cv-ev-asymcrit-all']),
      pick(['cv-ev-symsplit-all', 'cv-ev-asymclass-all',
        'cv-ev-asymtype-all', 'cv-ev-asymseg-all']),
    ].filter((g) => g.length);
    if (gGroups.length) {
      const rec = captureFigures(gGroups.map((g) => g.map((c) => c.id)), renderEvents);
      for (const sh of rec) { const pg = stackRecordings(sh); if (pg) pages.push(pg); }
    }

    /*
     * The POOLED transition matrix, last before the methods.
     *
     * Forced to the pooled scope for this one capture whatever the tab is set
     * to, because a report about the whole set should end on the whole set's
     * transitions — and if the reader has the page on a single recording, the
     * on-screen scope would otherwise decide what the document said. The
     * `layout` hook restores the scope before the redraw that puts the screen
     * back, so the tab is left exactly as it was found.
     */
    if (evRecs.length > 1) {
      $('status').textContent = 'building report \u2014 pooled transitions\u2026';
      await yieldToPaint();
      const keepScope = evTrScope;
      const rec = captureFigures([['cv-ev-tr']], renderEvents,
        { layout: (on) => { evTrScope = on ? 'all' : keepScope; } });
      for (const sh of rec) { const pg = stackRecordings(sh); if (pg) pages.push(pg); }
    }

    // The counts, then the methods: the numbers, then what produced them.
    $('status').textContent = 'building report \u2014 counts and methods\u2026';
    await yieldToPaint();
    const tGroup = pick(['cv-ev-tables-all']);
    if (tGroup.length) {
      const rec = captureFigures([tGroup.map((c) => c.id)], renderEvents);
      for (const sh of rec) { const pg = stackRecordings(sh); if (pg) pages.push(pg); }
    }
    const mGroup = pick(['cv-ev-methods']);
    if (mGroup.length) {
      const rec = captureFigures([mGroup.map((c) => c.id)], renderEvents);
      for (const sh of rec) { const pg = stackRecordings(sh); if (pg) pages.push(pg); }
    }
    if (!pages.length) throw new Error('nothing was recorded');
    const file = `larval_events_report_${stamp()}`;
    const { blob, pages: n } = await recordingsToA4PDF(pages, {
      title: 'Events report \u2014 larval locomotor model', background: bg,
    });
    download(`${file}.pdf`, blob);
    $('status').textContent = `exported ${file}.pdf \u2014 ${evRecs.length} `
      + `recording${evRecs.length === 1 ? '' : 's'} plus the group, `
      + `${n} A4 sheet${n === 1 ? '' : 's'}, editable vectors`;
  } catch (e) {
    console.error('report export failed', e);
    $('status').textContent = `report export failed: ${e.message}`;
  } finally {
    // Always put the page back on the recording the person was looking at,
    // whether the export finished or threw.
    evRecIdx = Math.min(keepIdx, evRecs.length - 1);
    const sel = $('ev-rec'); if (sel) sel.value = String(evRecIdx);
    runEvents();
  }
}

/**
 * The Events tab as an A4 PDF, one sheet per logical figure.
 *
 * Sheet 1 is what is on screen for the recording being viewed: the traces with
 * their classification lanes, and the per-recording panels that belong to it.
 * Sheet 2 is the group: composition across recordings, the symmetric/asymmetric
 * split, which criteria fired, the per-segment profile and the transition
 * matrix.
 *
 * Split this way rather than by canvas because the division people care about
 * is "this recording" against "all of them", and a reader comparing two
 * printouts wants those on separate sheets. One long page was the alternative
 * and is unreadable on screen and unprintable on paper.
 */
async function exportEventsPDF() {
  const bg = cssVar('--surface-1') || '#fff';
  const pick = (ids) => ids.map((id) => $(id)).filter((c) => c && c.width && c.height);
  /*
   * Sheets in reading order: the traces, then everything about the recording on
   * screen, then the group. The reader is checking one recording against the
   * set, so the single recording comes before the figures it is compared with.
   *
   * Split across sheets rather than stacked onto one. Eight panels on a single
   * A4 scales each to about a fifth of its on-screen size, where the axis
   * labels stop being readable — a sheet that cannot be read is not a smaller
   * version of the figure, it is a different and useless one.
   */
  const sheets = [
    pick(['cv-ev']),
    pick(['cv-ev-symsplit', 'cv-ev-asymtype', 'cv-ev-asymseg']),
    // What the set is MADE OF: the composition panels, together, because they
    // share a legend and are read against one another.
    pick(['cv-ev-comp', 'cv-ev-asymcomp-all', 'cv-ev-asymcrit-all']),
    // How asymmetric it is, and where.
    pick(['cv-ev-symsplit-all', 'cv-ev-asymclass-all',
      'cv-ev-asymtype-all', 'cv-ev-asymseg-all']),
    // The transition matrix is square and large; sharing a sheet shrinks both
    // it and whatever sits above it below the point of being readable.
    pick(['cv-ev-tr']),
  ];
  if (!sheets.some((sh) => sh.length)) {
    $('status').textContent = 'no figure on this tab to export'; return;
  }
  const file = `larval_events_${stamp()}`;
  const ids = sheets.map((sh) => sh.map((c) => c.id));

  /*
   * Vector first. A recorded pass gives a PDF whose contents are objects a
   * drawing program can edit; the raster path stays as the fallback, because
   * a flat but correct figure beats a failed export.
   */
  try {
    const rec = captureFigures(ids, renderEvents);
    const pages = rec.map((sh) => stackRecordings(sh)).filter(Boolean);
    if (!pages.length) throw new Error('nothing was recorded');
    const { blob, pages: n2 } = await recordingsToA4PDF(pages, {
      title: 'Events — larval locomotor model', background: bg,
    });
    download(`${file}.pdf`, blob);
    $('status').textContent = `exported ${file}.pdf — ${n2} A4 sheet${n2 === 1 ? '' : 's'}, `
      + 'editable vectors';
    return;
  } catch (e) {
    console.error('vector export failed, falling back to raster', e);
  }

  const pages = [];
  for (const sh of sheets) if (sh.length) pages.push(stackCanvases(sh, { background: bg }));
  if (!pages.length) { $('status').textContent = 'no figure on this tab to export'; return; }
  try {
    const { blob, lossless, pages: n2 } = await canvasesToA4PDF(pages, {
      title: 'Events — larval locomotor model',
    });
    download(`${file}.pdf`, blob);
    $('status').textContent = `exported ${file}.pdf — ${n2} A4 sheet${n2 === 1 ? '' : 's'}`
      + ' (raster — vector export unavailable)'
      + (lossless ? '' : ', JPEG-compressed');
  } catch (e) {
    $('status').textContent = `PDF export failed: ${e.message}`;
    console.error(e);
  }
}

/**
 * The function that redraws a tab, for the vector capture pass.
 *
 * Kept as an explicit map rather than guessed: a tab whose redraw is unknown
 * falls back to the raster export, which is the right failure. Guessing wrong
 * would re-run the wrong code and export a figure that is not the one on
 * screen.
 */
function paneRedraw(pane) {
  const id = pane ? pane.id : '';
  if (id === 'pane-peakmet') return evResult ? renderPeakMetrics : null;
  if (id === 'pane-events') return evResult ? renderEvents : null;
  return null;
}

/**
 * Re-run a tab's drawing into recorders instead of onto its canvases.
 *
 * `redraw` is the tab's own render function, called twice: once with the
 * capture hook in place, which paints nothing and collects the drawing
 * instead, and once after to put the real pixels back. Calling the render
 * function rather than the individual draw calls is what keeps this honest —
 * the recording is made by the same code path that produced what is on
 * screen, so the two cannot drift apart.
 *
 * @param groups  canvas ids, grouped into sheets
 * @returns the same grouping, each id replaced by its recording
 */
function captureFigures(groups, redraw, { width = 0, layout = null } = {}) {
  const byId = new Map();
  setCaptureHook((cv, cssHeight) => {
    /*
     * `width` overrides the on-screen width so a figure can be recorded at a
     * geometry suited to the page rather than to the monitor. The recorded
     * width is what the PDF scales from, so it has to be the width the figure
     * was actually drawn at — taking clientWidth here while the figure drew
     * itself narrower would pad the sheet with blank space.
     */
    const w = width || cv.clientWidth || 800;
    if (!w) return null;                     // hidden: let it draw normally
    const ctx = new VecCtx(w, cssHeight);
    byId.set(cv.id, { ops: ctx.ops, w, h: cssHeight });
    return { ctx, w, h: cssHeight };
  });
  if (layout) layout(true);
  try {
    redraw();
  } finally {
    setCaptureHook(null);
    // Cleared BEFORE the restoring redraw below, or the screen would be left
    // showing the export's layout instead of its own.
    if (layout) layout(false);
  }
  // Put the screen back: the capture pass left every canvas untouched, but the
  // DOM around them was rebuilt, so the real draw has to run again.
  redraw();
  return groups.map((ids) => ids.map((id) => byId.get(id)).filter(Boolean));
}

/*
 * Fill the Documentation's code blocks, and check that they are true.
 *
 * DOC_SOURCE is written by the build from the very files it is bundling, so
 * the text below is the source of the running function by construction. That
 * is an argument, though, not a guarantee: a mis-taken slice would publish
 * the wrong lines under the right name, and nothing would look wrong.
 *
 * So the claim is tested rather than asserted. Every block is compared with
 * Function.prototype.toString() on the live function — the actual object the
 * page just ran — with whitespace collapsed, since the embedded slice carries
 * the comment block above the declaration and toString does not. A block that
 * fails says so in place of the code. A reader who is checking the method
 * should be told the page cannot vouch for what it is showing; quietly
 * displaying it would be worse than displaying nothing.
 */
function docSymbol(name) {
  try {
    const fn = globalThis[name];
    if (typeof fn === 'function') return fn;
    // eslint-disable-next-line no-eval
    const v = eval(name);
    return typeof v === 'function' ? v : null;
  } catch (e) { return null; }
}

function docCodeMatches(name, code) {
  const fn = docSymbol(name);
  if (!fn) return null;                      // not a function: nothing to check
  const norm = (s) => String(s).replace(/\s+/g, ' ').trim();
  const live = norm(fn.toString());
  const shown = norm(code);
  // The slice starts at the comment block and may carry `export `; the live
  // text starts at `function`. Containment in that direction is the check.
  return shown.includes(live.slice(0, Math.min(live.length, 400)));
}

function renderDocCode() {
  const blocks = document.querySelectorAll('.code-doc[data-sym]');
  if (!blocks.length || typeof DOC_SOURCE === 'undefined') return;
  blocks.forEach((host) => {
    if (host.dataset.filled === '1') return;
    host.dataset.filled = '1';
    const name = host.dataset.sym;
    const entry = DOC_SOURCE[name];
    if (!entry) {
      host.innerHTML = `<div class="callout warn"><b>${name}</b> is not in this
        build's embedded source, so the page cannot show the code that ran.</div>`;
      return;
    }
    const ok = docCodeMatches(name, entry.code);
    const head = el('div', { style: 'display:flex;gap:10px;align-items:baseline;'
      + 'margin:14px 0 2px;font:12px var(--mono)' });
    head.appendChild(el('b', {}, name));
    head.appendChild(el('span', { style: 'color:var(--text-muted)' }, entry.file));
    head.appendChild(el('span', {
      style: `color:var(--${ok === false ? 'warn' : 'text-muted'})`,
      title: ok === false
        ? 'The embedded text does not match the function now running. Do not '
          + 'quote this block; rebuild the page.'
        : (ok === null
          ? 'Not a function at run time, so it cannot be compared — the text '
            + 'is the build’s own copy of the source.'
          : 'Checked against the running function at page load.'),
    }, ok === false ? '⚠ does not match the running code'
      : (ok === null ? 'embedded from source' : '✓ matches the running code')));
    host.appendChild(head);
    const pre = el('pre', { style: 'margin:0;padding:10px 12px;overflow:auto;'
      + 'background:var(--surface-2);border:1px solid var(--border);border-radius:6px;'
      + 'font:11.5px/1.5 var(--mono);white-space:pre' });
    pre.textContent = entry.code;
    host.appendChild(pre);
  });
}

/** Per-figure PNG/PDF controls under every documentation figure. */
function addDocFigureExports() {
  renderDocCode();
  const figs = document.querySelectorAll('#pane-docs figure');
  figs.forEach((fig, i) => {
    if (fig.dataset.exp) return;
    fig.dataset.exp = '1';
    const svg = fig.querySelector('svg');
    if (!svg) return;
    const bar = el('div', { class: 'figexp' });
    // direct child only — the abbreviation key is full of <b> too, and its
    // first entry would otherwise name every file after a cell type
    const label = (fig.querySelector('figcaption > b') || {}).textContent || `figure ${i + 1}`;
    const slug = label.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40);
    for (const fmt of ['png', 'pdf']) {
      const btn = el('button', { class: 'icon-btn', type: 'button' }, fmt.toUpperCase());
      btn.onclick = async () => {
        try {
          const cv = await rasterSVG(svgToCanvasURL(svg, { scale: 3 }),
            cssVar('--surface-1') || '#fff');
          await exportFigure(fmt, { canvas: cv, name: `fig-${slug || (i + 1)}` });
        } catch (e) { $('status').textContent = `export failed: ${e.message}`; }
      };
      bar.appendChild(btn);
    }
    fig.appendChild(bar);
  });
}

/*
 * The analysis settings as a file, and as a link.
 *
 * Both write the same object: the detection, grouping and asymmetry
 * parameters, plus the import settings that decide what the numbers mean
 * (frame rate, whether the trace was converted to ΔF/F₀, and whether that is
 * a fraction or a percentage). Leaving the import settings out would produce
 * a file that restores the thresholds but not the units they are thresholds
 * on, which reproduces nothing.
 *
 * The recording itself is deliberately not included. These files travel by
 * email and end up in supplementary material, and a parameter file that
 * quietly carries someone's data is a surprise nobody wants.
 */
const IMPORT_KEYS = ['fps', 'dff', 'dffwin', 'dffpct'];
/*
 * The choices that change the result without being numeric parameters:
 * smoothing on/off, drift removal, the noise and baseline rules, the sigma
 * unit, the asymmetry range and measure, and the class scheme. A file that
 * left these out restored the thresholds but ran them through whatever the
 * page happened to be set to.
 */
const CHOICE_KEYS = ['gauss', 'alsOn', 'noiseEst', 'baselineMode', 'sigmaUnit',
  'asymsegmax', 'asym-mode', 'scheme'];

function currentSettings() {
  const out = {};
  for (const k of [...EV_PARAM_KEYS, ...IMPORT_KEYS, ...CHOICE_KEYS]) {
    const e = $(`ev-${k}`);
    if (e) out[k] = e.type === 'checkbox' ? e.checked : e.value;
  }
  return out;
}

function applySettings(obj) {
  if (!obj || typeof obj !== 'object') return 0;
  let n = 0;
  for (const [k, v] of Object.entries(obj)) {
    const e = $(`ev-${k}`);
    if (!e) continue;
    if (e.type === 'checkbox') e.checked = !!v;
    else if (e.tagName === 'SELECT' && ![...e.options].some((o) => o.value === String(v))) {
      // The asymmetry range lists only the segments of a loaded recording, so
      // before an import the saved choice has no option to select. Held until
      // syncAsymSegOpts builds the list, instead of quietly becoming "all".
      e.dataset.want = String(v);
    } else e.value = String(v);
    n++;
  }
  /*
   * A loaded value is a choice, not a default: without this, the next run
   * recomputes minRange from the units and the ΔF/F₀ preset re-decides the
   * checkbox, and the file's values are overwritten before they are used.
   */
  if ('minRange' in obj && $('ev-minRange')) $('ev-minRange').dataset.auto = '0';
  if ('dff' in obj && $('ev-dff')) $('ev-dff').dataset.auto = '0';
  // These two live in variables as well as in their selects, and the
  // variables are what the analysis reads.
  if ($('ev-asym-mode')) evAsymMode = $('ev-asym-mode').value || evAsymMode;
  if ($('ev-scheme')) evScheme = $('ev-scheme').value || evScheme;
  return n;
}

/*
 * Settings files go through a real Save / Open dialog where the browser has
 * one (Chrome and Edge, including from a file:// page), so they can be kept
 * beside the recordings they were used on. Both dialogs share an id, which
 * makes the browser reopen the folder last used for settings rather than
 * Downloads. Firefox and Safari have no such dialog; there the file downloads
 * and loading uses the ordinary file chooser, exactly as before.
 */
const SETTINGS_PICKER = {
  id: 'ca-events-settings',
  startIn: 'documents',
  types: [{ description: 'Analysis settings', accept: { 'application/json': ['.json'] } }],
};

async function exportParams() {
  const name = `ca_events_params_${stamp()}.json`;
  const blob = new Blob([JSON.stringify(currentSettings(), null, 1)], { type: 'application/json' });
  if (!window.showSaveFilePicker) { download(name, blob); return; }
  try {
    const h = await window.showSaveFilePicker({ ...SETTINGS_PICKER, suggestedName: name });
    const w = await h.createWritable();
    await w.write(blob); await w.close();
    $('status').textContent = `settings saved as ${h.name}`;
  } catch (err) {
    if (err && err.name === 'AbortError') return;   // the dialog was cancelled
    // Anything else (a blocked folder, a policy) still gets the file out.
    download(name, blob);
  }
}

/** Apply a settings file, re-analysing whatever is already loaded. */
async function loadSettingsFile(f) {
  let n = 0;
  try { n = applySettings(JSON.parse(await f.text())); } catch (err) { n = 0; }
  if (!n) { $('status').textContent = `could not read ${f.name}`; return; }
  syncDetectorUI();
  if (evRecs.length) {
    /*
     * Re-read the recordings, then classify. Frame rate and ΔF/F₀ are
     * applied while a file is parsed, so re-running on the matrix already in
     * memory would use the new thresholds on data prepared under the old
     * import settings.
     */
    reparseRecordings();
    $('status').textContent = `${f.name} loaded — ${n} settings applied, `
      + `${evRecs.length} recording${evRecs.length > 1 ? 's' : ''} re-analysed`;
  } else {
    $('status').textContent = `${f.name} loaded — ${n} settings, used when `
      + 'you import recordings';
  }
}

async function importParams() {
  if (!window.showOpenFilePicker) { $('file-params').click(); return; }
  try {
    const [h] = await window.showOpenFilePicker(SETTINGS_PICKER);
    if (h) await loadSettingsFile(await h.getFile());
  } catch (err) {
    if (err && err.name === 'AbortError') return;
    $('file-params').click();
  }
}

function encodeState() {
  return encodeURIComponent(JSON.stringify(currentSettings()));
}

function decodeState(hash) {
  try { return applySettings(JSON.parse(decodeURIComponent(hash))); } catch (e) { return 0; }
}




// ---------------------------------------------------------------- events
let evResult = null, evSource = 'run', evImported = null, evParams = { ...DEFAULT_PARAMS };
/** Every imported recording, kept parsed so the view can switch without re-reading. */
let evRecs = [], evRecIdx = 0, evWinStart = 0;
// Display-only, so they re-render immediately and never mark the analysis stale.
let evYScale = 'own', evPeakR = 2.4;
/** Explicit x-axis window in seconds, or null for span-preset/slider control. */
let evWin = null;
let evScheme = 'coarse', evTrScope = 'one', evSide = 'L';
/**
 * Which bilateral-asymmetry measure runs. 'both' by default: they answer
 * different questions — one asks how often the two sides diverge at all, the
 * other asks whether a given wave was symmetric — and neither can be derived
 * from the other.
 */
let evAsymMode = 'chain';
/** Lane label for the chain measure, kept distinct from the point measure's. */
const CHAIN_ASYM_LANE = 'asymmetric (in chain)';
/*
 * The pipeline, fixed.
 *
 * This page analyses calcium imaging and nothing else, so there is one
 * detector and one grouping — the pair that reproduces the laboratory's
 * Python. They are still named rather than inlined, because every function
 * downstream reads them off the parameter object, and the Documentation
 * quotes them as the configuration a result was produced under.
 */
const evDetector = 'prominence';
const evChainer = 'network';
/** Lane mark style: 'auto' follows the grouping, or force 'dot'/'block'. */
let evMarker = 'auto';
/** Print the criterion code under each mark in the asymmetry lane. */
let evAsymCode = true;
/** Which boundary rule the span bars under the peaks show. */
let evSpanMode = 'extent';
/** Draw the network edges over the traces, and at what width. */
let evEdges = false;
let evEdgeW = 1;
/** The matrix the last classification ran on, so the sweep can reuse it. */
let evLastInput = null;
/**
 * Classes excluded from the composition figure and its tables, by scheme.
 *
 * Excluding a class does not re-run detection — the events are already
 * labelled — but it DOES change every percentage, because the remaining
 * classes are renormalised over the reduced total. Dropping Unclassified is
 * the usual reason: single-segment events support no direction claim, and
 * leaving them in the denominator shrinks every other class by a fifth or so.
 */
let evExcluded = { coarse: new Set(['asymmetry']), fine: new Set(['Asymmetry']) };
function excludedSet() {
  if (!evExcluded[evScheme]) evExcluded[evScheme] = new Set();
  return evExcluded[evScheme];
}
function activeTypes() {
  const ex = excludedSet();
  return scheme().types.filter((t) => !ex.has(t));
}

/**
 * Classes excluded from the ASYMMETRY analysis, by scheme.
 *
 * Deliberately a second set rather than the composition one above. The two
 * answer different questions: the composition asks what kinds of event the
 * preparation produced, and wants every class in it; the asymmetry figures ask
 * which events were left-right imbalanced, and one very common class can
 * dominate that summary without saying anything about the rest. Anterior
 * bursts are typically half the events in these recordings, so a pooled
 * asymmetry figure is mostly a statement about them.
 *
 * Excluding a class REMOVES its events from the asymmetry numbers; it does not
 * score them symmetric. The distinction matters: the segment restriction makes
 * untestable events symmetric, this makes them absent, and the denominators
 * move accordingly.
 */
let evAsymExcluded = { coarse: new Set(), fine: new Set() };
function asymExcludedSet() {
  if (!evAsymExcluded[evScheme]) evAsymExcluded[evScheme] = new Set();
  return evAsymExcluded[evScheme];
}
/** The classes the asymmetry figures are currently computed over. */
function asymTypes() {
  const ex = asymExcludedSet();
  return scheme().types.filter((t) => !ex.has(t));
}

/**
 * Re-tabulate every asymmetry summary from the per-event annotations.
 *
 * Each event already carries its own `asym` record — which criteria it met,
 * which side, which segments — written when the chains were built. So a class
 * exclusion needs no re-detection and no re-analysis: the summaries are simply
 * added up again over a smaller set of events, which is why ticking a box here
 * is instant where changing a detection parameter is not.
 *
 * Everything is recomputed together, including the per-segment profile, the
 * combinations and the side counts. Those three are not broken down by class
 * anywhere, so subtracting an excluded class from the stored totals is not
 * possible — and a figure that kept its old profile while the table beside it
 * moved would be worse than no exclusion at all.
 *
 * @param events    the scheme's event list for one recording
 * @param segNames  that recording's segment names, in order
 * @param excluded  Set of class names to drop
 * @returns {{table, perSeg: Map<NAME, count>}}
 */
function asymSummary(events, types, segNames, excluded) {
  const keep = (events || []).filter((e) => e.asym && !excluded.has(e.type));
  const table = asymReasonTable(keep, types.filter((t) => !excluded.has(t)));
  /*
   * The two analysis paths record `asym.segs` differently — the network path
   * by segment name, the threshold path by column index — because each works
   * in the terms its own graph is built from. Normalising to NAMES here is
   * what lets recordings that image different segment sets be pooled at all.
   */
  const perSeg = new Map();
  for (const e of keep) {
    if (!e.asym.any || !e.asym.segs) continue;
    for (const sg of e.asym.segs) {
      const nm = typeof sg === 'number' ? (segNames || [])[sg] : sg;
      if (nm === undefined) continue;
      const k = String(nm).toUpperCase();
      perSeg.set(k, (perSeg.get(k) || 0) + 1);
    }
  }
  return { table, perSeg };
}

/**
 * The colour chip that precedes a class name in prose and in controls.
 *
 * Module scope, not a local inside the render function: the asymmetry controls
 * are built outside it, and a second copy would be one more thing to keep in
 * step with the palette.
 */
function swatch(t) {
  return `<span style="display:inline-block;width:10px;height:10px;border-radius:2px;`
    + `background:var(${scheme().colours[t]});margin-right:7px;vertical-align:-1px"></span>`;
}

/**
 * The per-class tick boxes for the asymmetry analysis.
 *
 * Rendered whenever the section exists, INCLUDING when every class is
 * excluded and there is nothing left to summarise. An earlier version drew it
 * inside the statistics block, so pressing "none" removed the block, the row
 * and the "all" button with it, and left no way back short of reloading.
 */
function asymClassControls(excluded, nLeft) {
  return `<div class="toolbar" style="font-size:12px;margin:0 0 8px;align-items:flex-start">
      <span style="color:var(--text-muted);padding-top:3px">classes in the
        asymmetry analysis</span>
      <div style="display:flex;flex-wrap:wrap;gap:4px 14px;flex:1">
        ${scheme().types.map((t) => `<label class="check"
          style="margin:0;white-space:nowrap">
          <input type="checkbox" class="ev-acls" data-cls="${t}"${
  excluded.has(t) ? '' : ' checked'}>
          <span style="color:var(--text-secondary)">${swatch(t)}${t}</span></label>`).join('')}
      </div>
      <button class="icon-btn" id="ev-acls-all" title="Put every class back into the asymmetry analysis">all</button>
      <button class="icon-btn" id="ev-acls-none" title="Take every class out, then tick back the one you want to look at">none</button>
    </div>
    ${excluded.size ? `<div class="callout" style="margin:0 0 12px">
      <b>${[...excluded].join(', ')} excluded from the asymmetry analysis.</b>
      Every asymmetry number and figure on this tab is recomputed over the
      remaining ${nLeft} event${nLeft === 1 ? '' : 's'} &mdash; the excluded
      events are <i>removed from the denominator</i>, not counted as symmetric.
      The trace figure below follows too: those events keep their own lane and
      marks, but lose their hollow asymmetry outline and their row in the
      asymmetry lane. They are still detected, still classified, and still in
      the composition figure and the exported CSV.</div>` : ''}`;
}

/**
 * What a figure title has to say about how its numbers were restricted.
 *
 * Both restrictions change what the figure means and neither is visible in the
 * bars, so a PNG or a PDF sheet lifted out of the page would otherwise carry
 * no record of them. `inner` is for titles that already open a parenthesis of
 * their own.
 */
function asymSuffix(a, inner = false) {
  const ex = asymExcludedSet();
  const bits = [];
  if (a.asymRange) bits.push(`tested in ${a.asymRange}`);
  if (ex.size) bits.push(`excl. ${[...ex].join(', ')}`);
  if (!bits.length) return '';
  return inner ? `, ${bits.join('; ')}` : ` (${bits.join('; ')})`;
}

/** The one place the active classification scheme is decided. */
function scheme() { return SCHEMES[evScheme] || SCHEMES.coarse; }
/** That scheme's event list for an analysis — never re-detected, only relabelled. */
function schemeEvents(a) { return evScheme === 'fine' ? (a.fineEvents || []) : (a.events || []); }

function eventsHost() {
  const h = $('events-host');
  if (h.dataset.built) return;
  h.dataset.built = '1';
  /** What each detection parameter does, shown on hover. */
  const PARAM_HELP = {
    onFrac: 'Burst ONSET threshold, as a fraction of each trace\'s own robust '
      + 'range (5th percentile to maximum). A burst starts when the normalised '
      + 'trace rises through this. The offset threshold is derived from it '
      + '(0.6x, capped at onFrac-0.05) rather than set separately, so the '
      + 'hysteresis band cannot be closed by accident — two thresholds stop a '
      + 'noisy trace chattering in and out at the boundary.',
    asymRescue: 'WEAK-PEAK RESCUE, as a fraction of the detector\'s own '
      + 'prominence threshold. 1 is OFF and is the default. Where a component '
      + 'has a peak in a segment on one side and nothing on the other, this '
      + 'looks at the other side\'s trace for a local maximum within symTol '
      + 'and accepts it if its prominence reaches this fraction of the bar the '
      + 'detector applied — so 0.6 means "six tenths of what a peak had to '
      + 'clear in this recording". Such a segment then fires WEAK rather than '
      + 'UNILATERAL, because a side that responded faintly is a different '
      + 'finding from a side that did not respond. It adds no peaks to '
      + 'detection, the components, or the peak metrics: it only decides '
      + 'whether the quiet side counts as having taken part.',
    asymOnFrac: 'PRESENCE threshold for the asymmetry test, as a fraction of '
      + 'the range of the two sides POOLED for that segment. A side counts as '
      + 'having taken part in a segment only if it rises through this; if one '
      + 'side does and the other does not, the event fires the UNILATERAL '
      + 'criterion. At 0.5 a contralateral response reaching 40% of its '
      + 'partner is scored absent, which calls the event unilateral when it '
      + 'was really much weaker on one side — lower this and such events '
      + 'usually move to the AMPLITUDE criterion instead, which is the more '
      + 'honest description. It does not change how many peaks or events are '
      + 'found: it is not the detector\'s threshold, and it is normalised '
      + 'against the pair rather than against one trace, which is why it is '
      + 'separate from onFrac.',
    maxLag: 'How far ahead in time to look in the NEIGHBOURING segment when '
      + 'chaining bursts into one event, in seconds. A chain grows outwards '
      + 'from each unclaimed burst, taking whichever burst in the next segment '
      + 'has the closest onset within this window. Too small and real waves '
      + 'break into fragments; too large and unrelated bursts get joined.',
    minSpan: 'How many segments an event must span to count as a FULL-extent '
      + 'wave rather than an abortive burst. It is also capped at 60% of the '
      + 'live segments, so a recording with several silent rows does not make '
      + 'every wave look abortive.',
    refractory: 'Minimum interval between two burst ONSETS in the same '
      + 'segment, in seconds. Onsets closer than this are merged into one '
      + 'burst, which stops a double-peaked plateau being counted twice.',
    minRange: 'A segment whose signal range is below this is treated as SILENT '
      + 'and excluded — from detection and from the anterior/posterior zones. '
      + 'It is in the trace\'s OWN UNITS, so it must match the read-out: about '
      + '10 mV for membrane potential, 0.02 for dF/F0 or raw intensity. Set '
      + 'too low for voltage, sub-threshold ripple on a cell that never fired '
      + 'gets normalised up and counted as bursts.',
    asymThr: 'POINT measure only. Threshold on the normalised LEFT-RIGHT '
      + 'difference at the anterior pair, in the same 0-1 units as the burst '
      + 'thresholds. See the asymmetry note below the figure for how the '
      + 'difference is formed.',
    asymLag: 'CHAIN measure only. How far apart the two sides\' onsets may be '
      + 'within one segment of a chain before that counts as an asymmetry, in '
      + 'seconds. A wave moves about 0.25 s per segment, so 0.5 s is roughly '
      + 'two segments of delay between the sides.',
    asymAmp: 'CHAIN measure only. How much the two sides\' peaks may differ '
      + 'within one segment before that counts as an asymmetry, as a fraction '
      + 'of the larger. Measured on a scale SHARED by the two sides, so a '
      + 'genuinely weaker hemisegment stays weaker instead of being '
      + 'normalised back up to match.',
    asymExtent: 'CHAIN measure only. How many segments the two sides\' reach '
      + 'may differ by during one event before that counts as an asymmetry. '
      + 'This is the test that catches a wave dying early on one side.',
  };
  /*
   * Units printed after the box, because a number without one is a number
   * whose meaning has to be looked up. The dimensionless ones still get an
   * entry, naming what they are a fraction OF — "0.4" alone says nothing,
   * "0.4 x larger" says which of the two sides it is measured against.
   */
  const PARAM_UNIT = {
    maxLag: 's', asymLag: 's', refractory: 's', minSpan: 'segments',
    asymExtent: 'segments',
    asymThr: '\u00d7 range', asymOnFrac: '\u00d7 pair range',
    asymAmp: '\u00d7 larger', asymRescue: '\u00d7 threshold',
    onFrac: '\u00d7 range', minRange: 'signal units',
  };
  const pnum = (k, step, min, max) => {
    const u = PARAM_UNIT[k];
    return `<label title="${(PARAM_HELP[k] || '').replace(/"/g, '&quot;')}">${k} `
    + `<input type="number" id="ev-${k}" value="${DEFAULT_PARAMS[k]}" step="${step}" `
    + `min="${min}" max="${max}" style="width:68px" `
    + `title="${(PARAM_HELP[k] || '').replace(/"/g, '&quot;')}">`
    + (u ? ` <span style="color:var(--text-muted)">${u}</span>` : '')
    + '</label>';
  };
  h.innerHTML = `
    <div class="toolbar">
      <label>Source <select id="ev-src">
        <option value="run">last simulation run</option>
        <option value="csv">imported CSV</option>
      </select></label>
      <label>Cell <select id="ev-cell"></select></label>
      <label id="ev-rec-wrap" style="display:none">Recording <select id="ev-rec"></select></label>
      <label>Side <select id="ev-side">
        <option value="L">classify left</option>
        <option value="R">classify right</option>
        <option value="mean">classify L+R mean</option>
      </select></label>
      <label title="How each event is drawn in the classification lanes.

DOTS give every event one circle of the same size, so they can be counted at a
glance and a long event does not shout louder than a short one; a hairline
behind each circle still shows its extent.

BLOCKS size each event by its duration.

AUTO uses dots for network components and blocks for onset chains.">Marks
        <select id="ev-marker">
        <option value="auto">auto</option>
        <option value="dot">dots — one circle per event</option>
        <option value="block">blocks — width is duration</option>
      </select></label>
      <label>Scheme <select id="ev-scheme">
        <option value="coarse">5 classes — waves, bursts, asymmetry</option>
        <option value="fine">10 classes — direction &times; extent</option>
      </select></label>
      <label title="Which bilateral-asymmetry measure runs. The COMPONENT
measure starts from a detected event and asks whether THAT event was
symmetric, on four independent tests; it is the one the figures and the
criterion tables report. The POINT measure is independent of events: it
watches the left-right difference of the anterior segment pair continuously
and logs a moment each time it crosses a threshold, whether or not anything
else is happening. They answer different questions.">Asymmetry <select id="ev-asym-mode">
        <option value="chain">component tests only</option>
        <option value="both">component tests + anterior-pair points</option>
        <option value="point">anterior-pair points only</option>
      </select></label>
      <button class="icon-btn" id="ev-go">Classify</button>
      <button class="icon-btn" id="ev-import">Import recordings…</button>
      <button class="icon-btn" id="ev-csv" disabled>Export events</button>
      <button class="icon-btn" id="ev-png">PNG</button>
      <button class="icon-btn" id="ev-pdf">PDF</button>
      <button class="icon-btn" id="ev-report" title="One PDF for the whole set:
every loaded recording in turn — its traces with the classification, its
asymmetry figures, its composition and its transition matrix — then the
group figures, and a methods section built from the current settings.

Each recording is re-analysed under the CURRENT parameters as it is reached, so
this takes roughly as long as classifying them all again. The status line
counts them off, and the recording you were looking at is restored
afterwards.">Report PDF</button>
      <input type="file" id="ev-file" accept=".csv,.txt" multiple style="display:none">
      <span id="ev-note" style="color:var(--text-muted)"></span>
    </div>
    <div class="callout" id="ev-orient">
      <b>This page finds propagation events in segmental calcium traces and
      classifies them.</b>
      <br><br>
      Press <b>Import recordings…</b> and choose one or more CSVs — one
      column per ROI, named <code>Mean(&lt;segment&gt;&lt;side&gt;)</code>, e.g.
      <code>Mean(a3l)</code>. Everything is analysed on import; load several and
      they are compared as a group.
      <br><br>
      Peaks are found by <b>prominence</b>, locally, so that small thoracic
      events survive alongside large abdominal ones, and linked into events as
      the connected components of a <b>bilateral network</b> built on peak
      time. This reproduces the laboratory's Python pipeline, peak for peak and
      component for component.
      <br><br>
      Every step, with the code that performs it:
      <a href="#d-events" data-doc="d-events">the method</a> ·
      <a href="#d-detect" data-doc="d-detect">detection</a> ·
      <a href="#d-network" data-doc="d-network">grouping</a> ·
      <a href="#d-asym" data-doc="d-asym">asymmetry</a>
      in the Documentation.
    </div>
    <div class="toolbar" style="font-size:12px">
      <span style="color:var(--text-muted)">imaging</span>
      <label>frame rate <input type="number" id="ev-fps" value="5" step="0.5" min="0.1"
        max="200" style="width:62px"> fps</label>
      <label><input type="checkbox" id="ev-dff" checked> &Delta;F/F&#8320; with rolling baseline</label>
      <label>window <input type="number" id="ev-dffwin" value="60" step="10" min="5"
        max="600" style="width:62px"> s</label>
      <label class="check" title="Express ΔF/F₀ as a PERCENTAGE.

Applied at conversion, so every figure, table and export carries the same unit
and a number read off the plot is the number in the CSV. Detection is
unaffected — the prominence threshold is a multiple of each trace's own SD
and scales with the data — and minRange, the one absolute threshold, is
rescaled with it so the same segments stay silent.">
        <input type="checkbox" id="ev-dffpct"> as&nbsp;%</label>
      <span id="ev-dff-note" style="color:var(--warn)"></span>
    </div>
    <div class="toolbar" style="font-size:12px">
      <span style="color:var(--text-muted)" title="How individual peaks or
bursts are FOUND in each trace, and how the trace is prepared first. Nothing
here links events together — that is the grouping row below.">1 · find peaks</span>
      <span title="Peaks are found by PROMINENCE: scipy.signal.find_peaks as the
laboratory's Python pipeline runs it. A local test — how far a peak stands
above the higher of its two flanking valleys — which is what calcium imaging
needs, because small thoracic events ride on a high or drifting baseline and no
global threshold can see them without admitting noise everywhere else."
        style="color:var(--text-muted)">method <b style="color:var(--text)">prominence</b>
        — find_peaks, Python parity</span>
      <span id="ev-prom-wrap" style="display:none">
        <label title="Peak Sensitivity, as in the Python GUI. The prominence
threshold is std(trace) x sensitivity/20 for raw data, or sensitivity/100 once
the trace is already in 0-1 units. Higher means fewer peaks.">sensitivity
          <input type="number" id="ev-sens" value="10" step="1" min="1" max="50"
            style="width:58px"></label>
        <label title="Apply the lab's Gaussian smoothing before detection. The
prominence threshold is taken from the SMOOTHED trace, so this changes the
peak set as well as the trace."><input type="checkbox" id="ev-gauss" checked>
          Gaussian</label>
        <label title="The lab's sigma setting. Samples = sigma/1000 x recording
length, so the same value smooths a long recording harder than a short one —
reproduced as-is for parity.">&sigma; <input type="number" id="ev-gsigma"
          value="0.2" step="0.1" min="0" max="20" style="width:58px"></label>
      <label class="check" title="Remove slow baseline drift (photobleaching)
with Asymmetric Least Squares before finding peaks, as the lab's peak-picking
GUI does.

Turn this ON for measurement work. The peak metrics use the 2nd percentile of
the whole trace as a resting level, which is only a resting level once drift
has been taken out; with drift left in, most peaks never return to the 30%
threshold before the next event and are flagged truncated.

It re-detects: removing drift lowers the noise floor, and the prominence
threshold is a fraction of the signal's SD, so the peak and component counts
WILL change."><input type="checkbox" id="ev-alsOn"> ALS&nbsp;drift</label>
      <label title="How sigma is estimated for the prominence threshold.

SD is the lab's Python and keeps parity with it. MAD is 1.4826x the median
absolute deviation: the SAME quantity as SD on pure noise, but events barely
move a median, so a busy trace no longer raises its own bar with its own
transients. Measured on one RP3 recording, SD runs 1.07x to 1.88x above the
robust estimate depending on how active the trace is.

It re-detects: MAD finds MORE peaks, concentrated in the traces SD
over-thresholds. Check what it adds before adopting it, and note that it
departs from the Python.">
        noise <select id="ev-noiseEst">
          <option value="sd">SD — Python parity</option>
          <option value="mad">MAD — robust</option>
        </select></label>
      <label title="Which baseline an AMPLITUDE is measured from. Measurement
only — detection, the components and the classes never use it, so the peak
count does not move.

GLOBAL is the 2nd percentile of the whole trace, one floor for the whole
recording, and is the lab's Python. It answers 'how high did this reach'.

LOCAL is the foot the event rose from: a low percentile of a short window at
the trough before the peak. It answers 'how much did this event add', usually
the better question for a transient riding on a plateau.

Local also moves the 30% crossings, so it changes duration, rise and decay too
— and it sharply reduces TRUNCATION, because the threshold sits higher and
the trace has less far to fall before the next event arrives. On two RP3
recordings truncation fell from 45% to 17% with ALS on, and from 85% to 20%
with it off.

Caveats: within one burst each peak rides on the previous one's decay, so
their amplitudes stop sharing a scale — global is the fairer rule for
comparing peaks INSIDE a single burst. The first peak of a trace has no
preceding trough and keeps the global baseline.">
        amp base <select id="ev-baselineMode">
          <option value="global">global — Python parity</option>
          <option value="local">local — event foot</option>
        </select></label>
      <label title="How a smoothing width is read.

'relative' is this page's original convention — a thousandth of the recording
length — which keeps a figure looking the same whatever the recording and is
wrong for measurement: the same setting smooths a 4,000-frame recording five
times harder than an 800-frame one, so amplitudes pooled across recordings of
different lengths are not comparable.

'frames' and 'seconds' are absolute and are what a methods section can state.">
        &sigma;&nbsp;unit <select id="ev-sigmaUnit">
          <option value="relative">relative</option>
          <option value="frames">frames</option>
          <option value="seconds">seconds</option></select></label>
      </span>
      ${pnum('minRange', 0.01, 0, 1000)}
      <span id="ev-prom-wrap2" style="display:none">
        <button class="icon-btn" id="ev-sens-sweep" title="Count the peaks
found at every sensitivity from 1 to 20, on the current cell, so the value can
be chosen from where the count settles rather than by guessing.">sensitivity
          sweep</button>
      </span>
    </div>
    <div id="ev-sweep" style="display:none"></div>


    <div class="toolbar" style="font-size:12px" id="ev-row-grp">
      <span style="color:var(--text-muted)" title="How the peaks or bursts found
above are LINKED into events. Which of these apply depends on the grouping
method; the ones that do not are greyed.">2 · link into events</span>
      <span title="Peaks are linked into events as the connected components of the
laboratory's NETWORK: a graph on peak time in which adjacent segments of one
side are joined by propagation edges and the two sides of one segment by
symmetry edges. A component spans BOTH sides, so it is the whole bilateral
event, and its laterality is a property of it rather than something tested for
afterwards." style="color:var(--text-muted)">grouping
        <b style="color:var(--text)">network components</b> — Python parity</span>
      <span id="ev-net-wrap" style="display:none">
        <label title="Maximum time between peaks in ADJACENT segments on the
same side for them to be linked, in seconds.">prop tol
          <input type="number" id="ev-propTol" value="2" step="0.1" min="0"
            max="20" style="width:58px"> <span
            style="color:var(--text-muted)">s</span></label>
        <label title="Maximum time between the LEFT and RIGHT peaks of one
segment for them to be linked, in seconds. Avoid an exact multiple of the frame
interval - at 5 fps, 0.2 s puts one-frame pairs exactly on the boundary.">sym tol
          <input type="number" id="ev-symTol" value="0.25" step="0.05" min="0"
            max="10" style="width:58px"> <span
            style="color:var(--text-muted)">s</span></label>
        <label title="A component shorter than this cannot be classified as a
propagation, however its segments are arranged.">burst &lt;
          <input type="number" id="ev-burstDuration" value="1" step="0.1" min="0"
            max="30" style="width:58px"> s</label>
      </span>
    </div>
    <div class="toolbar" style="font-size:12px" id="ev-row-asym">
      <span style="color:var(--text-muted)" title="Tests applied to events that
have already been found and classified. Changing these never changes how many
events there are, only which of them count as asymmetric.">3 · asymmetry tests</span>
      ${pnum('asymThr', 0.05, 0.05, 1)}
      ${pnum('asymLag', 0.05, 0, 10)} ${pnum('asymAmp', 0.05, 0, 1)}
      ${pnum('asymExtent', 1, 1, 11)}
      ${pnum('asymRescue', 0.05, 0.2, 1)}
      <label title="Restricts the asymmetry tests to this segment and
everything ANTERIOR of it. Posterior segments in a fillet are often the
worst-behaved part of a recording \u2014 the preparation is pinned there, the
tissue can sit at a different depth, and one side may carry visibly more signal
for reasons that have nothing to do with the circuit \u2014 so an asymmetry
measured there can be a property of the preparation.

This changes the TESTS, not the events: detection, chaining and classification
still use every segment, so a wave that reached A6 is still a full propagation.
A chain whose only asymmetric segments lie outside the range is counted as
SYMMETRIC, not dropped.">asym&nbsp;segments
        <select id="ev-asymsegmax"><option value="">all</option></select></label>


      <button class="icon-btn" id="ev-apply" title="Re-run detection on the
displayed recording AND every other loaded recording, all under the parameters
above. Nothing above takes effect until this is pressed.">Apply to all traces</button>
      <button class="icon-btn" id="ev-reset-p" title="Restore the default
detection parameters and re-run.">Defaults</button>
      <span id="ev-stale" style="color:var(--warn-ink);background:var(--warn-bg);
        border:1px solid var(--warn-border);border-radius:4px;padding:2px 7px;
        display:none">parameters changed — press Apply</span>
    </div>
    <div class="toolbar" style="font-size:12px">
      <span style="color:var(--text-muted)">view</span>
      <label>span <select id="ev-span">
        <option value="0">whole recording</option>
        <option value="300">300 s</option>
        <option value="120">120 s</option>
        <option value="60">60 s</option>
        <option value="30">30 s</option>
      </select></label>
      <label style="flex:1;min-width:200px">start
        <input type="range" id="ev-start" min="0" max="100" value="0" step="0.1"
          style="width:220px;vertical-align:middle" disabled></label>
      <label title="Exact x-axis window, in seconds. Typing here overrides the
span preset and the slider; clear both boxes, or pick a span preset, to go
back. Out-of-range or reversed values are corrected rather than refused.">from
        <input type="number" id="ev-from" step="1" min="0" placeholder="s"
          style="width:72px"></label>
      <label>to <input type="number" id="ev-to" step="1" min="0" placeholder="s"
        style="width:72px"></label>
      <button class="icon-btn" id="ev-zoom-in" title="Zoom in on the middle of the
view. On the figure: Ctrl + wheel zooms at the cursor, drag selects a time
range, Shift + drag or Shift + wheel pans, double-click shows everything.">+</button>
      <button class="icon-btn" id="ev-zoom-out" title="Zoom out.">&minus;</button>
      <button class="icon-btn" id="ev-pan-l" title="Pan earlier by half a view.">&#9664;</button>
      <button class="icon-btn" id="ev-pan-r" title="Pan later by half a view.">&#9654;</button>
      <button class="icon-btn" id="ev-win-all" title="Show the whole recording
again.">whole</button>
      <label title="How each trace row is scaled vertically.

'own range' scales every row to its own 2-99.5 percentile, which shows the
SHAPE of each segment's activity and deliberately hides how big it is: a
near-silent segment is drawn as tall as a strongly active one.

'shared' puts every row on one scale in the signal's own units, so segments
can be compared with each other. A labelled scale bar replaces the per-row
normalisation note.">y&nbsp;scale <select id="ev-yscale">
        <option value="own">own range</option>
        <option value="shared">shared, real units</option></select></label>
      <label title="Radius of the ring drawn at each detected maximum, in
pixels. 0 hides them.">peak&nbsp;dots <input type="number" id="ev-peakR"
        value="2.4" step="0.2" min="0" max="8" style="width:56px"></label>
      <label title="Which boundary rule the orange bar under each peak shows.

EVENT EXTENT is how wide the event is drawn and how long the component lasts.
It does not change with amp base.

MEASURED 30% is the onset-offset pair the Duration figure on the Peak metrics
tab is built from, so the bar and that table agree. It follows amp base. A
truncated peak has no measured offset, so its bar is drawn faint and runs only
to the trough where the search gave up.

The two disagree: on one RP3 recording the extent ran 0.89x the measured
duration under a global baseline and 1.20x under a local one.">
        bars <select id="ev-spanMode">
          <option value="extent">event extent</option>
          <option value="measured">measured 30%</option>
        </select></label>
      <label class="check" title="Draws the network's own edges over the traces.

SOLID WITH AN ARROW: propagation — u fired, then v did, within propTol.
DASHED: concurrent — the same frame, so there is no order to point at.
DOTTED: symmetry — left to right within one segment, within symTol.

These are the links the components were built from, so this is how to check a
classification against the traces it came from: a backward wave should show
arrows running up the rows, and a burst should show mostly dotted and dashed.
Only available under network-component grouping.">
        <input type="checkbox" id="ev-edges"> edges</label>
      <label title="Edge line width in pixels. Thin reads better on a dense
recording; thicker is for a figure that will be shrunk onto a page.">
        width <input type="number" id="ev-edgeW" value="1" min="0.25" max="4"
          step="0.25" style="width:52px"></label>
      <label class="check" title="Prints which criteria fired under each mark
in the asymmetry lane: u unilateral, l lag, a amplitude, e extent, joined with
+ when several fired. A code is omitted where it would overlap its neighbour
rather than being drawn on top of it; the CSV export carries every one.">
        <input type="checkbox" id="ev-asymcode" checked> asym&nbsp;codes</label>
      <span id="ev-span-note" style="color:var(--text-muted)"></span>
    </div>

    <div id="ev-out"></div>`;
  $('ev-go').addEventListener('click', runEvents);
  /*
   * Detection parameters are READ when a classification runs, not watched.
   * Typing in a box therefore changes nothing on screen, and before this the
   * page gave no sign of that — the figures carried on showing results from
   * the previous parameters with nothing to say so. Rather than re-classify on
   * every keystroke (with several recordings loaded that is seconds of work
   * per digit typed, and a half-typed number is a different number), the
   * change is made visible and applying it is one button.
   */
  for (const k of EV_PARAM_KEYS) {
    const e = $(`ev-${k}`);
    if (e) e.addEventListener('input', markEvStale);
  }
  $('ev-apply').addEventListener('click', runEvents);
  $('ev-reset-p').addEventListener('click', () => {
    for (const k of EV_PARAM_KEYS) {
      const e = $(`ev-${k}`);
      if (e) e.value = String(DEFAULT_PARAMS[k]);
    }
    const m = $('ev-minRange');
    if (m) { m.dataset.auto = '1'; m.value = String(defaultMinRange()); }
    if ($('ev-asymsegmax')) $('ev-asymsegmax').value = '';
    if ($('ev-alsOn')) $('ev-alsOn').checked = false;
    if ($('ev-sigmaUnit')) $('ev-sigmaUnit').value = 'relative';
    runEvents();
  });
  for (const k of ['ev-sens', 'ev-gauss', 'ev-gsigma']) {
    const e = $(k); if (e) e.addEventListener('input', markEvStale);
  }
  $('ev-sens-sweep').addEventListener('click', sensitivitySweep);
  for (const k of ['ev-propTol', 'ev-symTol', 'ev-burstDuration']) {
    const e = $(k); if (e) e.addEventListener('input', markEvStale);
  }
  /*
   * Stale rather than an immediate re-run, like its neighbours in that
   * toolbar: the row says nothing above takes effect until Apply, and a
   * control there that quietly re-ran would make the sentence false for all
   * of them.
   */
  if ($('ev-asymsegmax')) $('ev-asymsegmax').addEventListener('change', markEvStale);
  for (const k of ['ev-alsOn', 'ev-sigmaUnit', 'ev-noiseEst', 'ev-baselineMode']) {
    const e = $(k); if (e) e.addEventListener('change', markEvStale);
  }
  $('ev-src').addEventListener('change', (e) => {
    evSource = e.target.value; evCellOpts(); syncDetectorUI();
  });
  $('ev-import').addEventListener('click', () => $('ev-file').click());
  $('ev-file').addEventListener('change', importEventsCSV);
  $('ev-rec').addEventListener('change', (e) => { evRecIdx = Number(e.target.value); runEvents(); });
  // A dropdown, like Side and Recording, so it re-runs rather than going
  // stale — the parameters badge is for the typed boxes, where a half-entered
  // number should not trigger anything.
  $('ev-cell').addEventListener('change', runEvents);
  const mr = $('ev-minRange');
  if (mr) mr.addEventListener('input', () => { mr.dataset.auto = '0'; });
  $('ev-scheme').addEventListener('change', (e) => { evScheme = e.target.value; renderEvents(); });
  // Purely how the lanes are drawn, so this re-renders rather than re-running.
  $('ev-marker').addEventListener('change', (e) => { evMarker = e.target.value; renderEvents(); });
  // Changing the measure changes what is detected, not only what is drawn, so
  // this re-runs rather than re-rendering.
  $('ev-asym-mode').addEventListener('change', (e) => {
    evAsymMode = e.target.value; syncParamScope(); runEvents();
  });
  $('ev-side').addEventListener('change', (e) => { evSide = e.target.value; runEvents(); });
  /*
   * The window has one source of truth: evWin, in seconds. The span preset and
   * the slider are shortcuts that WRITE to it rather than a second mechanism
   * running beside it — two mechanisms for one window is how a figure ends up
   * disagreeing with the control that supposedly set it.
   */
  $('ev-span').addEventListener('change', () => {
    evWinStart = 0; $('ev-start').value = '0'; evWin = null;
    $('ev-from').value = ''; $('ev-to').value = '';
    renderEvents();
  });
  $('ev-start').addEventListener('input', (e) => {
    evWinStart = Number(e.target.value) / 100; evWin = null;
    $('ev-from').value = ''; $('ev-to').value = '';
    renderEvents();
  });
  const readWin = () => {
    const f = $('ev-from').value.trim(), t2 = $('ev-to').value.trim();
    if (f === '' && t2 === '') { evWin = null; renderEvents(); return; }
    evWin = { from: f === '' ? null : Number(f), to: t2 === '' ? null : Number(t2) };
    renderEvents();
  };
  $('ev-from').addEventListener('change', readWin);
  $('ev-to').addEventListener('change', readWin);
  if ($('ev-yscale')) {
    $('ev-yscale').addEventListener('change', (e) => {
      evYScale = e.target.value; renderEvents();
    });
  }
  if ($('ev-peakR')) {
    // 'input' as well as 'change', so dragging the spinner or typing a digit
    // shows immediately rather than waiting for the field to lose focus.
    for (const ev of ['input', 'change']) {
      $('ev-peakR').addEventListener(ev, (e) => {
        const v = Number(e.target.value);
        evPeakR = Number.isFinite(v) && v >= 0 ? v : 2.4;
        renderEvents();
      });
    }
  }
  if ($('ev-asymcode')) {
    $('ev-asymcode').addEventListener('change', (e) => {
      evAsymCode = e.target.checked;
      renderEvents();
    });
  }
  if ($('ev-spanMode')) {
    $('ev-spanMode').addEventListener('change', (e) => {
      evSpanMode = e.target.value;
      renderEvents();
    });
  }
  if ($('ev-edges')) {
    $('ev-edges').addEventListener('change', (e) => {
      evEdges = e.target.checked;
      renderEvents();
    });
  }
  if ($('ev-edgeW')) {
    for (const ev of ['change', 'input']) {
      $('ev-edgeW').addEventListener(ev, (e) => {
        const v = Number(e.target.value);
        if (!Number.isFinite(v) || v < 0.25 || v > 4) return;
        evEdgeW = v;
        renderEvents();
      });
    }
  }
  $('ev-zoom-in').addEventListener('click', () => EVW.zoom(0.5));
  $('ev-zoom-out').addEventListener('click', () => EVW.zoom(2));
  $('ev-pan-l').addEventListener('click', () => EVW.pan(-0.5));
  $('ev-pan-r').addEventListener('click', () => EVW.pan(0.5));
  $('ev-win-all').addEventListener('click', () => {
    evWin = null; evWinStart = 0;
    $('ev-from').value = ''; $('ev-to').value = '';
    $('ev-span').value = '0'; $('ev-start').value = '0';
    renderEvents();
  });
  $('ev-dff').addEventListener('change', () => { $('ev-dff').dataset.auto = '0'; });
  if ($('ev-dffpct')) {
    $('ev-dffpct').addEventListener('change', (e) => {
      /*
       * minRange moves with the units.
       *
       * It is the only threshold on this page in the data's own units rather
       * than a multiple of something measured from the data, so without this
       * ticking "as %" would make it a hundred times laxer and quietly
       * un-silence every segment it was excluding.
       */
      const mr = $('ev-minRange');
      // Only a value the user typed needs moving by hand; an automatic one is
      // recomputed by syncMinRange, which knows about the unit.
      if (mr && mr.dataset.auto === '0') {
        const v = Number(mr.value);
        if (Number.isFinite(v)) mr.value = String(e.target.checked ? v * 100 : v / 100);
      } else {
        syncMinRange();
      }
    });
  }
  for (const k of ['ev-fps', 'ev-dff', 'ev-dffwin', 'ev-dffpct']) {
    $(k).addEventListener('change', () => { if (evRecs.length) reparseRecordings(); });
  }
  $('ev-csv').addEventListener('click', () => {
    if (!evResult) return;
    const meta = `# motor events — ${(evImported && evImported.name) || 'imported CSV'}\n` +
      `# ${Object.entries(evResult.params).map(([k, v]) => `${k}=${v}`).join(' ')}`;
    download(`larval_events_${stamp()}.csv`, new Blob([eventsToCSV(evResult.events, meta)], { type: 'text/csv' }));
  });
  $('ev-png').addEventListener('click', () => exportFigure('png', { pane: $('pane-events'), name: 'events' }));
  $('ev-pdf').addEventListener('click', exportEventsPDF);
  if ($('ev-report')) {
    $('ev-report').addEventListener('click', () => { exportEventsReport(); });
  }
  evCellOpts();
  syncDetectorUI();
}

/*
 * One CSV can hold several indicators or cell types, named in the column
 * headers. The selector offers whichever the file declares and disables
 * itself when there is only one, so a single-indicator recording — the usual
 * case — shows a control that cannot be set wrong.
 */
function evCellOpts() {
  const sel = $('ev-cell');
  sel.innerHTML = '';
  const cells = (evImported && evImported.cells && evImported.cells.length) ? evImported.cells : ['(from file)'];
  cells.forEach((c) => sel.appendChild(el('option', { value: c }, c)));
  sel.disabled = cells.length < 2;
}

/**
 * `minRange` is in the trace's own units, so its sensible value depends on
 * what is being classified. Membrane potential needs about 10 mV to separate a
 * plateau from sub-threshold ripple; ΔF/F₀ and raw intensity need the original
 * 0.02. One value for all three let a 4.5 mV wobble on a cell that never fired
 * be normalised up into a full set of events.
 */
function defaultMinRange() {
  // Percent ΔF/F₀ is the same signal a hundred times larger, so the only
  // threshold expressed in the data's own units has to move with it, or it
  // silently stops excluding anything.
  const pct = !!($('ev-dffpct') && $('ev-dffpct').checked
    && $('ev-dff') && $('ev-dff').checked);
  return pct ? 2 : 0.02;
}

function syncMinRange() {
  const e = $('ev-minRange');
  if (!e) return;
  if (e.dataset.auto === '0') return;       // the user has overridden it
  e.value = String(defaultMinRange());
}

/**
 * Anterior-to-posterior order for a segment NAME, so segments pooled across
 * recordings sort along the body rather than alphabetically (which would put
 * A10 between A1 and A2, and the thorax after the abdomen).
 */
function segOrder(name) {
  const m = /^([TA])(\d+)$/i.exec(String(name).trim());
  if (!m) return 999;
  const k = parseInt(m[2], 10);
  return m[1].toUpperCase() === 'T' ? k : 100 + k;
}

/** The detection parameters exposed in the toolbar, in display order. */
const EV_PARAM_KEYS = ['minRange',
  'asymThr', 'asymLag', 'asymAmp', 'asymExtent', 'asymRescue',
  'sens', 'gsigma', 'propTol', 'symTol', 'burstDuration'];

function readEvParams() {
  const p = { ...DEFAULT_PARAMS };
  for (const k of EV_PARAM_KEYS) {
    const e = $(`ev-${k}`); if (e) p[k] = Number(e.value);
  }
  p.offFrac = Math.min(p.onFrac * 0.6, p.onFrac - 0.05);
  p.detector = evDetector;
  if ($('ev-sens')) p.sensitivity = Number($('ev-sens').value) || 10;
  if ($('ev-gauss')) p.gaussOn = $('ev-gauss').checked;
  if ($('ev-gsigma')) p.gaussSigma = Number($('ev-gsigma').value);
  p.chainer = evChainer;
  // A name, not a number, so it stays out of the numeric EV_PARAM_KEYS loop.
  if ($('ev-asymsegmax')) {
    const s = $('ev-asymsegmax');
    p.asymSegMax = s.value || s.dataset.want || '';
  }
  if ($('ev-alsOn')) p.alsOn = $('ev-alsOn').checked;
  if ($('ev-noiseEst')) p.noiseEst = $('ev-noiseEst').value;
  if ($('ev-baselineMode')) p.baselineMode = $('ev-baselineMode').value;
  if ($('ev-sigmaUnit')) p.sigmaUnit = $('ev-sigmaUnit').value || 'relative';
  for (const k of ['propTol', 'symTol', 'burstDuration']) {
    const e = $(`ev-${k}`); if (e) p[k] = Number(e.value);
  }
  return p;
}

/**
 * Peaks found at every sensitivity from 1 to 20, on the loaded matrix.
 *
 * The sensitivity is the one parameter of the Python detector with no
 * principled value — the lab's own recordings were run at 6 and at 10 — and
 * its effect is strongly non-linear, so guessing is poor. The curve usually
 * has a steep noise-dominated climb at low values and a shoulder where it
 * flattens; the shoulder is the defensible choice, and seeing it is quicker
 * than running the analysis three times.
 */
function sensitivitySweep() {
  const host = $('ev-sweep');
  if (!evLastInput || !evLastInput.M) {
    host.style.display = '';
    host.innerHTML = '<div class="callout warn">Classify once first — the sweep '
      + 'runs on the matrix that is loaded.</div>';
    return;
  }
  const { M, t } = evLastInput;
  const p = readEvParams();
  const xs = [], ys = [];
  for (let s = 1; s <= 20; s++) {
    let n = 0;
    for (const x of M) n += prominenceBursts(x, t, { ...p, sensitivity: s }).length;
    xs.push(String(s)); ys.push(n);
  }
  const cur = Number($('ev-sens').value) || 10;
  /*
   * A shoulder is reported only if there really is one: the step must fall
   * below 5% AND stay below for every step after it. Taking the first step
   * under 5% on its own finds a "shoulder" in any smoothly decaying curve and
   * hands back a confident-looking number with nothing behind it.
   */
  let shoulder = null;
  const small = (j) => ys[j - 1] > 0 && Math.abs(ys[j] - ys[j - 1]) / ys[j - 1] < 0.05;
  for (let i = 1; i < ys.length; i++) {
    if (!small(i)) continue;
    let all = true;
    for (let j = i; j < ys.length; j++) if (!small(j)) { all = false; break; }
    if (all) { shoulder = i + 1; break; }
  }
  const at = (s) => (s >= 1 && s <= ys.length ? ys[s - 1] : null);
  const a6 = at(6), a10 = at(10);
  const spread = (a6 && a10) ? `<b>${a6}</b> at 6 against <b>${a10}</b> at 10, a
      ${Math.round((100 * (a6 - a10)) / a6)}% difference — those two are not
      interchangeable settings for this recording. ` : '';
  host.style.display = '';
  host.innerHTML = `<div class="plotwrap"><canvas class="plot" id="cv-ev-sens"></canvas></div>
    <div class="callout">Peaks found across all ${M.length} rows of
      <b>${evLastInput.label || 'this matrix'}</b> at each sensitivity, with the
      current Gaussian setting. At <b>${cur}</b> the detector finds
      <b>${at(cur) ?? '—'}</b>. ${spread}
      ${shoulder
        ? `The count flattens from about <b>${shoulder}</b> onwards and stays
           flat, so below that most of what is gained is noise.`
        : `<b>There is no shoulder in this curve</b> — the count decays smoothly
           the whole way, with no value at which the detector stops caring about
           the setting. The sensitivity therefore cannot be read off the data;
           it has to be set by judging whether the extra peaks are real, which
           the lanes at a short span are the place to do.`}</div>`;
  drawBars($('cv-ev-sens'), {
    labels: xs, values: ys, title: 'Peaks found vs sensitivity',
    yLabel: 'peaks, all rows', colour: '--evc-fwd-full',
    highlight: [String(cur)],
  });
}

/**
 * Show the prominence controls only when that detector is selected, and pick
 * the detector from the source until the user overrides it.
 */
/**
 * Grey out the parameters the current detector and grouping do not read.
 *
 * Every one of these is live in the code for SOME configuration, so none can
 * simply be removed; but a parameter that looks adjustable and is never read
 * is worse than one visibly out of scope, because a reader who changes it
 * assumes the result reflects it. Greyed and disabled, with a title saying
 * which setting would bring it back, so the row still teaches what exists.
 */
function syncParamScope() {
  const scope = [
    ['ev-asymThr', evAsymMode !== 'chain', 'the anterior-pair point measure'],
    ['ev-asymLag', evAsymMode !== 'point', 'the component asymmetry tests'],
    ['ev-asymAmp', evAsymMode !== 'point', 'the component asymmetry tests'],
    ['ev-asymExtent', evAsymMode !== 'point', 'the component asymmetry tests'],
    ['ev-asymRescue', evAsymMode !== 'point', 'the component asymmetry tests'],
    ['ev-asymsegmax', evAsymMode !== 'point', 'the component asymmetry tests'],
  ];
  for (const [id, on, who] of scope) {
    const e = $(id); if (!e) continue;
    e.disabled = !on;
    const lab = e.closest('label') || e.parentElement;
    if (lab) {
      lab.style.opacity = on ? '' : '0.42';
      if (!on) lab.dataset.scopeNote = `Not used: this applies to ${who}.`;
      else delete lab.dataset.scopeNote;
    }
  }
}

/*
 * Keep the controls honest about what the one pipeline uses.
 *
 * There is a single detector and a single grouping here, so nothing switches
 * any more; what remains is hiding or re-labelling the controls that the
 * network grouping does not read. A control that looks available and does
 * nothing is worse than one visibly out of scope, because a reader assumes
 * the figure reflects it — which is exactly how a presence threshold that was
 * never applied came to be quoted in a methods section.
 */
function syncDetectorUI() {
  /*
   * The network grouping builds its graph from BOTH sides, so "classify left /
   * right / L+R" selects nothing for it.
   */
  const sideSel = $('ev-side');
  if (sideSel) {
    sideSel.disabled = true;
    sideSel.title = 'Not used by the network grouping, which builds its graph '
      + 'from both sides at once \u2014 left and right are joined by symmetry '
      + 'links, so there is no side to classify from.';
    const lab = sideSel.closest('label');
    if (lab) lab.style.opacity = '0.5';
  }
  for (const id of ['ev-prom-wrap', 'ev-prom-wrap2', 'ev-net-wrap']) {
    const e = $(id); if (e) e.style.display = '';
  }
  /*
   * minRange is not a detection threshold here: prominence gates on its own
   * standard-deviation rule, and this only decides which rows count as silent.
   */
  const mr = $('ev-minRange');
  if (mr && mr.parentElement) {
    mr.parentElement.title = 'This decides which rows are treated as SILENT '
      + 'and excluded from the anterior/posterior zones. It does not set a '
      + 'detection threshold \u2014 the prominence rule does that.';
  }
  syncParamScope();
}

/** Show or hide the "not applied yet" badge beside the Apply button. */
function setEvStale(on) {
  const s = $('ev-stale'), b = $('ev-apply');
  if (s) s.style.display = on ? '' : 'none';
  if (b) {
    b.style.borderColor = on ? 'var(--warn-border)' : '';
    b.style.fontWeight = on ? '600' : '';
  }
}
function markEvStale() { setEvStale(true); }

/** Options for the importer, read from the imaging toolbar. */
function evImportOpts() {
  return {
    fps: Number($('ev-fps').value) || null,
    dff: $('ev-dff').checked,
    dffWindowS: Number($('ev-dffwin').value) || 60,
    dffPercent: !!($('ev-dffpct') && $('ev-dffpct').checked),
  };
}

/**
 * Say so when the loaded traces look like RAW INTENSITY and dF/F0 is off.
 *
 * The prominence detector unticks dF/F0 to hold parity with the lab's Python,
 * which is right, but it leaves every amplitude on the page in camera units —
 * and those are not comparable between segments, because a brighter segment
 * gives a bigger number for the same fractional change. That is invisible
 * unless someone goes looking, so the page says it rather than waiting to be
 * asked.
 *
 * The test is deliberately crude: dF/F0 traces sit around zero and go
 * negative, raw fluorescence does not. A false positive costs one line of
 * text; a false negative costs a figure in the wrong units.
 */
function evDffNote() {
  const el = $('ev-dff-note');
  if (!el) return;
  const rec = evRecs[evRecIdx];
  const on = $('ev-dff') && $('ev-dff').checked;
  if (!rec || !rec.M || !rec.M.length || on) { el.textContent = ''; return; }
  const y = rec.M[0];
  let mn = Infinity, sum = 0, n = 0;
  for (const v of y) { if (Number.isFinite(v)) { if (v < mn) mn = v; sum += v; n++; } }
  const looksRaw = n > 0 && mn > 0 && sum / n > 5;
  el.textContent = looksRaw
    ? '\u25b2 these look like raw intensity \u2014 amplitudes are in camera '
      + 'units and are not comparable between segments'
    : '';
  el.title = looksRaw
    ? 'Baseline brightness differs between segments, so the same fractional '
      + 'change gives a bigger number in a brighter one. On one RP3 recording '
      + 'the abdomen sits 1.36x brighter than the thorax, and the raw '
      + 'thorax-to-abdomen amplitude step reads about 5x where \u0394F/F\u2080 '
      + 'puts it near 2.7x. Tick \u0394F/F\u2080 to normalise \u2014 your '
      + 'choice then sticks, and it applies to every figure and table on the '
      + 'page. Note that it changes the peak set, so it departs from the '
      + 'Python parity the prominence detector is holding.'
    : '';
}

/** Re-parse every loaded recording after a frame-rate or ΔF/F₀ change. */
function reparseRecordings() {
  const o = evImportOpts();
  const kept = [];
  for (const rec of evRecs) {
    try {
      const parsed = parseCSV(rec.text, o);
      parsed.name = rec.name; parsed.text = rec.text; parsed.raw = rec.text;
      kept.push(parsed);
    } catch (err) { kept.push({ ...rec, error: err.message }); }
  }
  evRecs = kept;
  evRecIdx = Math.min(evRecIdx, evRecs.length - 1);
  evRecOpts();
  runEvents();
}

function evRecOpts() {
  const wrap = $('ev-rec-wrap'), sel = $('ev-rec');
  wrap.style.display = evRecs.length > 1 ? '' : 'none';
  sel.innerHTML = '';
  evRecs.forEach((r, i) => sel.appendChild(el('option', { value: String(i) }, r.name)));
  sel.value = String(evRecIdx);
}

function importEventsCSV(e) {
  const files = [...e.target.files]; if (!files.length) return;
  /*
   * Settle the calcium preset BEFORE parsing, not after. The rolling baseline
   * is applied while the file is read, so flipping the control once the matrix
   * exists changes the checkbox without changing the data — which is how an
   * import came back with 107 components where the pipeline being matched
   * gives 91.
   */
  const o = evImportOpts();
  const read = (f) => new Promise((res) => {
    const r = new FileReader();
    r.onload = () => {
      try {
        const parsed = parseCSV(r.result, o);
        parsed.name = f.name; parsed.text = r.result; parsed.raw = r.result;
        res(parsed);
      } catch (err) { res({ name: f.name, text: r.result, error: err.message }); }
    };
    r.readAsText(f);
  });
  $('ev-note').textContent = `reading ${files.length} file${files.length > 1 ? 's' : ''}…`;
  Promise.all(files.map(read)).then((parsed) => {
    evRecs = parsed;
    evRecIdx = parsed.findIndex((r) => !r.error);
    if (evRecIdx < 0) evRecIdx = 0;
    evImported = evRecs[evRecIdx];
    evSource = 'csv'; $('ev-src').value = 'csv';
    evRecOpts(); evCellOpts(); syncDetectorUI();
    const bad = parsed.filter((r) => r.error);
    if (bad.length) {
      $('ev-note').innerHTML = `<span style="color:var(--series-8)">`
        + `${bad.length} of ${parsed.length} could not be read: `
        + bad.map((b) => `${b.name} (${b.error})`).join('; ') + `</span>`;
    }
    if (!bad.length) {
      const g = evRecs[evRecIdx];
      $('ev-note').textContent = `${evRecs.length} recording${evRecs.length > 1 ? 's' : ''} loaded — `
        + `${g.segNames.length} segments (${g.segNames.join(' ')}), `
        + `${g.Mright ? 'two sides' : 'one side'}, ${Number($('ev-fps').value)} fps`;
    }
    if (evRecs.some((r) => !r.error)) runEvents();
  });
}

function runEvents() {
  eventsHost();
  syncMinRange();
  const p = readEvParams();
  let inp, label;
  if (!evRecs.length) { $('ev-note').textContent = 'import a recording first'; return; }
  const rec = evRecs[evRecIdx];
  if (!rec || rec.error) { $('ev-note').textContent = `${rec ? rec.name : 'this file'} could not be read`; return; }
  evImported = rec;
  inp = rec; label = rec.name || 'imported CSV';
  if (rec.cells && rec.cells.length > 1) {
    try {
      inp = parseCSV(rec.text || '', { ...evImportOpts(), preferCell: $('ev-cell').value });
    } catch (e) { /* keep */ }
  }
  evLastInput = { M: inp.M, t: inp.t, label };
  // Which side drives detection. The other is still drawn, so a classification
  // can be checked against the hemisegment it was NOT computed from.
  const bothSides = inp.M && inp.Mright && inp.Mright.length === inp.M.length;
  let det = inp;
  if (bothSides && evSide === 'R') {
    det = { ...inp, M: inp.Mright, Mright: inp.M };
  } else if (bothSides && evSide === 'mean') {
    det = { ...inp,
      M: inp.M.map((x, i) => {
        const r = inp.Mright[i], o = new Float64Array(x.length);
        for (let k = 0; k < x.length; k++) o[k] = (x[k] + r[k]) / 2;
        return o;
      }),
      Mright: inp.M };
  }
  try {
    // `det` may have the sides swapped (classify-right) or hold their mean, so
    // the true left and right go separately: the chain-based measure names
    // sides in its output and cannot work them out from the detection view.
    evResult = analyseMatrix({ ...det, params: p,
      trueL: inp.M, trueR: bothSides ? inp.Mright : null, asymMode: evAsymMode });
  } catch (err) { $('ev-note').textContent = `classification failed: ${err.message}`; return; }
  evResult.label = label;
  evResult.t = inp.t;
  // Draw the detected side solid and the other dashed, whichever was chosen.
  evResult.M = det.M; evResult.Mright = (bothSides ? det.Mright : null) || null;
  // Describes what the TRACES show, which is both sides in their own colour
  // whatever the classify-side setting does; that setting chooses which side
  // the threshold detector reads, not which side is drawn.
  evResult.sideLabel = bothSides ? 'left red, right blue' : 'one side only';
  evResult.isCSV = evSource === 'csv';
  evResult.dff = !!inp.dff;
  evResult.dffPercent = !!inp.dffPercent;
  evResult.bleach = inp.bleach || null;
  $('ev-csv').disabled = false;

  // Every loaded recording is classified under the same parameters, so the
  // summary is a comparison rather than six separate analyses. This is what
  // "apply to all traces" does: it is not a separate pass over the group, it
  // is this one, re-run.
  evResult.all = null;
  if (evSource === 'csv' && evRecs.length > 1) {
    const wantCell = $('ev-cell').value;
    evResult.all = evRecs.map((r) => {
      if (r.error) return { name: r.name, error: r.error };
      try {
        /*
         * Re-parse against the SELECTED cell. The stored parse is whatever the
         * file offered first, so with multi-cell files the group summary was
         * silently classifying a different cell from the one on screen — two
         * numbers for the same recording that could not both be right. Files
         * with a single cell re-parse to the same thing, so this costs only
         * the parse.
         */
        let src = r;
        if (r.cells && r.cells.length > 1 && r.text) {
          try {
            const q = parseCSV(r.text, { ...evImportOpts(), preferCell: wantCell });
            q.name = r.name; src = q;
          } catch (e) { /* fall back to the stored parse */ }
        }
        const a = analyseMatrix({ ...src, params: p,
          trueL: src.M, trueR: src.Mright || null, asymMode: evAsymMode });
        return { name: r.name, durMin: a.durMin, events: a.events, fineEvents: a.fineEvents,
          chainAsym: a.chainAsym, asymReasons: a.asymReasons, segNames: a.segNames,
          peakTags: a.peakTags,
          // Carried so the counts table can show what was set aside, not only
          // what was classified.
          singleNode: a.network ? a.network.singleNode : 0,
          singleSegment: a.network ? a.network.singleSegment : 0,
          silent: a.silent.filter(Boolean).length, nSeg: a.nSeg };
      } catch (err) { return { name: r.name, error: err.message }; }
    });
  }
  setEvStale(false);
  renderEvents();
  evDffNote();
}

/**
 * Fill the asymmetry-range control from the segments actually loaded.
 *
 * Offering a fixed T2..A8 list would let the user restrict to a segment the
 * recording does not contain, which reads as "no restriction" in the analysis
 * and as a restriction in the control. The selection is preserved across
 * recordings when the name still exists, because switching recording should
 * not silently widen the tests.
 */
function syncAsymSegOpts(segNames) {
  const sel = $('ev-asymsegmax');
  if (!sel || !segNames || !segNames.length) return;
  const want = sel.dataset.want || sel.value;
  delete sel.dataset.want;
  const sig = segNames.join(',');
  if (sel.dataset.sig === sig) return;
  sel.dataset.sig = sig;
  sel.innerHTML = `<option value="">all segments</option>`
    + segNames.map((nm) => `<option value="${String(nm).toLowerCase()}">`
      + `${String(nm).toUpperCase()} and anterior</option>`).join('');
  const lower = segNames.map((x) => String(x).toLowerCase());
  sel.value = lower.includes(want) ? want : '';
}

/** Was this segment inside the asymmetry range the analysis ran with? */
function asymSegKept(a, name) {
  const inc = (a.asymRange || '').split('\u2013');
  if (inc.length < 1 || !a.segNames) return true;
  const order = a.segNames.map((x) => String(x).toUpperCase());
  const last = order.indexOf(inc[inc.length - 1]);
  const i = order.indexOf(String(name).toUpperCase());
  return last < 0 || i < 0 || i <= last;
}

/*
 * Zoom and pan for the time-axis figures.
 *
 * A `timeWindow` holds the view as last DRAWN and turns gestures into a new
 * window, which it hands to its `apply` callback once per animation frame —
 * so a burst of wheel events costs one redraw, not thirty. `apply(null)` means
 * "the whole recording". What a window is stored AS belongs to the figure: the
 * events figure writes evWin, so its from/to boxes can never disagree with it.
 */
function timeWindow(apply) {
  const w = { t0: 0, t1: 1, lo0: 0, hi0: 1, pending: undefined };
  /** Record what the figure actually drew, which gestures start from. */
  w.sync = (t0, t1, lo0, hi0) => Object.assign(w, { t0, t1, lo0, hi0 });
  w.set = (f, g) => {
    const full = w.hi0 - w.lo0;
    if (!(full > 0)) return;
    const span = Math.min(full, Math.max(g - f, full / 2000, 1e-3));
    f = Math.max(w.lo0, Math.min(f, w.hi0 - span));
    // Back at the whole recording: release the window rather than pin it.
    const whole = span >= full - 1e-9;
    w.t0 = whole ? w.lo0 : f; w.t1 = whole ? w.hi0 : f + span;
    const first = w.pending === undefined;
    w.pending = whole ? null : [w.t0, w.t1];
    if (first) {
      requestAnimationFrame(() => {
        const p = w.pending;
        w.pending = undefined;
        apply(p);
      });
    }
  };
  /** Scale the width by `k` around time `c` (the middle by default). */
  w.zoom = (k, c = null) => {
    if (c === null) c = (w.t0 + w.t1) / 2;
    w.set(c - (c - w.t0) * k, c + (w.t1 - c) * k);
  };
  /** Shift by `frac` of the current width. */
  w.pan = (frac) => { const d = (w.t1 - w.t0) * frac; w.set(w.t0 + d, w.t1 + d); };
  w.whole = () => w.set(w.lo0, w.hi0);
  return w;
}

/**
 * Mouse gestures on a time-axis canvas. The canvases are rebuilt on every
 * render, so these are attached afresh each time and need no removal.
 *
 *   Ctrl/Cmd + wheel (or trackpad pinch)  zoom at the cursor
 *   Shift + wheel, or horizontal scroll   pan
 *   drag                                  zoom to the selected time range
 *   Shift + drag                          pan
 *   double-click                          whole recording
 *   click                                 `onClick(x, y)`, if given
 *
 * A plain wheel is left to scroll the page: these figures are tall, and
 * capturing the wheel would trap the reader inside them.
 */
function attachPlotZoom(cv, geo, W, onClick = null) {
  // Read when an event fires, not now: a canvas redrawn in place passes the
  // same object with new values instead of attaching a second set of handlers.
  const local = (e) => {
    const r = cv.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  };
  const inPlot = (p) => p.x >= geo.padL && p.x <= geo.padL + geo.plotW
    && p.y >= geo.yTop && p.y <= geo.yBot;
  const timeAt = (x) => W.t0 + ((x - geo.padL) / geo.plotW) * (W.t1 - W.t0);

  cv.addEventListener('mousemove', (e) => {
    cv.style.cursor = inPlot(local(e)) ? (e.shiftKey ? 'grab' : 'crosshair') : '';
  });
  cv.addEventListener('wheel', (e) => {
    const p = local(e);
    if (!inPlot(p)) return;
    if (e.ctrlKey || e.metaKey) {
      e.preventDefault();
      W.zoom(Math.exp(Math.max(-1, Math.min(1, e.deltaY * 0.002))), timeAt(p.x));
    } else if (e.shiftKey || Math.abs(e.deltaX) > Math.abs(e.deltaY)) {
      e.preventDefault();
      const d = e.deltaX || e.deltaY;
      W.pan(Math.max(-0.5, Math.min(0.5, d * 0.001)));
    }
  }, { passive: false });
  cv.addEventListener('dblclick', (e) => {
    if (inPlot(local(e))) W.whole();
  });
  cv.addEventListener('mousedown', (e) => {
    const p0 = local(e);
    if (e.button !== 0 || !inPlot(p0)) return;
    e.preventDefault();
    const { padL, plotW, yTop, yBot } = geo;
    // preventDefault stops the browser focusing the canvas, and a focusable
    // canvas (the inspector's) needs focus for its arrow keys.
    if (cv.tabIndex >= 0) cv.focus({ preventScroll: true });
    const pan = e.shiftKey;
    const start = { t0: W.t0, t1: W.t1 };
    const sPerPx = (start.t1 - start.t0) / plotW;
    // Measured once: a pan re-renders, which may replace this canvas, and a
    // detached element reports a zero rectangle.
    const r0 = cv.getBoundingClientRect();
    const at0 = (ev) => ({ x: ev.clientX - r0.left, y: ev.clientY - r0.top });
    let box = null;
    if (!pan) {
      // The selection is a plain element over the canvas, so dragging it
      // costs nothing: the figure is redrawn once, on release.
      box = document.createElement('div');
      box.style.cssText = `position:absolute;pointer-events:none;
        top:${cv.offsetTop + yTop}px;height:${yBot - yTop}px;
        left:${cv.offsetLeft + p0.x}px;width:0;
        background:var(--series-1);opacity:0.15;
        border-left:1px solid var(--series-1);border-right:1px solid var(--series-1)`;
      cv.parentElement.appendChild(box);
    } else {
      cv.style.cursor = 'grabbing';
    }
    const clampX = (x) => Math.max(padL, Math.min(padL + plotW, x));
    const move = (ev) => {
      const p = at0(ev);
      if (pan) {
        const d = -(p.x - p0.x) * sPerPx;
        W.set(start.t0 + d, start.t1 + d);
      } else {
        const a = clampX(Math.min(p0.x, p.x)), b = clampX(Math.max(p0.x, p.x));
        box.style.left = `${cv.offsetLeft + a}px`;
        box.style.width = `${b - a}px`;
      }
    };
    const up = (ev) => {
      window.removeEventListener('mousemove', move);
      window.removeEventListener('mouseup', up);
      if (pan) return;
      box.remove();
      const p = at0(ev);
      const a = clampX(Math.min(p0.x, p.x)), b = clampX(Math.max(p0.x, p.x));
      // A click, not a drag: leave the view alone.
      if (b - a < 5) { if (onClick) onClick(p0.x, p0.y); return; }
      W.set(start.t0 + (a - padL) * sPerPx, start.t0 + (b - padL) * sPerPx);
    };
    window.addEventListener('mousemove', move);
    window.addEventListener('mouseup', up);
  });
}

/** The events figure's window, stored as evWin like the from/to boxes. */
const EVW = timeWindow((p) => {
  if (p === null) { $('ev-win-all').click(); return; }
  evWin = { from: p[0], to: p[1] };
  $('ev-from').value = p[0].toFixed(1); $('ev-to').value = p[1].toFixed(1);
  renderEvents();
});

/*
 * The canvas copies of the tables that the PDF exports carry, kept on the
 * page but collapsed.
 *
 * Collapsed to zero height rather than hidden with display:none or a closed
 * <details>: either of those gives the canvas a width of 0, and the exports
 * draw a table at the width of its canvas on screen — so a hidden copy would
 * come out at a fallback width, with different line breaks and type size from
 * what was exported before. Zero height keeps the full width and changes
 * nothing in the PDF.
 */
const pdfPrevOpen = new Set();
function pdfPreview(key, title, inner) {
  const open = pdfPrevOpen.has(key);
  return `<div class="pdfprev${open ? ' open' : ''}" data-key="${key}">
    <button type="button" class="pdfprev-toggle" aria-expanded="${open}">${title}</button>
    <div class="pdfprev-body">${inner}</div></div>`;
}

function renderEvents() {
  const a = evResult;
  if (!a) return;
  syncAsymSegOpts(a.segNames);
  const S2 = scheme();
  // ALL classes for the lanes, the counts table and the transitions — dropping
  // a class there would hide events rather than reweight them. The composition
  // figure alone uses the filtered set, because that is the only place a
  // percentage is taken.
  const TYPES = S2.types, COL = S2.colours;
  // The point measure's own class, named differently by the two schemes.
  const ASYM = evScheme === 'fine' ? 'Asymmetry' : 'asymmetry';
  /*
   * Present only in network-builder mode. Declared here, at the top, because
   * the asymmetry section and the scheme note both branch on it and both run
   * before the network summary is built — declaring it beside that summary
   * put it in the temporal dead zone and took the whole render down.
   */
  const NET = a.network;
  const COMP_TYPES = activeTypes();
  const n = (v, d = 1) => (Number.isFinite(v) ? v.toFixed(d) : '—');
  const evs = schemeEvents(a);
  const here = countsByType(evs, TYPES);

  /*
   * Percentages, to two decimals, for reading the composition figure off a
   * table instead of off a bar.
   *
   * The denominator is the classes the FIGURE renormalises over, not every
   * class in the table. Excluding a class rescales the bars, so a percentage
   * taken over all classes would not be the number printed in the bar, which
   * is the whole reason for the column. Excluded classes get no percentage
   * rather than a percentage of a total they are not part of.
   */
  const pct2 = (v, tot) => (tot > 0 && Number.isFinite(v) ? ((100 * v) / tot).toFixed(2) : '—');
  const compTotOf = (counts) => COMP_TYPES.reduce((s, t) => s + (counts[t] || 0), 0);
  const hereCompTot = compTotOf(here.counts);
  const PCT_TITLE = 'Percent of this recording’s events, over the same classes the '
    + 'composition figure renormalises over — so these are the numbers printed in the bars. '
    + 'A class excluded from the figure shows no percentage.';

  // ---- per-recording summary, all files under the same parameters ----
  const recs = a.all ? a.all.filter((r) => !r.error) : [];
  let allTbl = '';
  if (recs.length > 1) {
    const pooled = {}; for (const t of TYPES) pooled[t] = 0;
    let dur = 0, pn = 0, sumSN = 0, sumSS = 0;
    const perRec = recs.map((r) => {
      const evsR = evScheme === 'fine' ? r.fineEvents : r.events;
      const c = countsByType(evsR, TYPES);
      dur += r.durMin; pn += c.n;
      sumSN += r.singleNode || 0; sumSS += r.singleSegment || 0;
      for (const t of TYPES) pooled[t] += c.counts[t];
      // How many events of each class were asymmetric, so the composition can
      // be shaded by it rather than needing a second chart beside it.
      const asym = {}; for (const t of TYPES) asym[t] = 0;
      for (const e of evsR) if (e.asym && e.asym.any) asym[e.type] = (asym[e.type] || 0) + 1;
      return { name: r.name, durMin: r.durMin, ...c, asym, evs: evsR,
        sn: r.singleNode || 0, ss: r.singleSegment || 0,
        chainAsym: r.chainAsym, asymReasons: r.asymReasons, segNames: r.segNames };
    });
    a._perRec = perRec;
    allTbl = `<table class="metrics" data-scope="all" style="margin-bottom:18px">
      <caption>Event counts by class</caption>
      <tr><th>recording</th><th style="text-align:right">min</th>`
      + TYPES.map((t) => `<th style="text-align:right;font-weight:400;font-size:11px">${swatch(t)}${t}</th>`).join('')
      + `<th style="text-align:right">total</th>`
      /*
       * The set-aside counts, after the total and visibly apart from it.
       * They are not classes of event — they are what did not become an
       * event — so adding them into the same run of columns would invite
       * summing them with the rest.
       */
      + `<th style="text-align:right;font-weight:400;font-size:11px;color:var(--text-muted)"
          title="Components confined to ONE segment: a single peak on one side, or a bilateral pair with no link to a neighbouring segment. They span no second segment, so they carry no direction or extent and are not counted as events.">single segment, one side</th>`
      + `<th style="text-align:right;font-weight:400;font-size:11px;color:var(--text-muted)"
          title="Components confined to ONE segment with both sides present. Excluded from the event list for the same reason.">single segment, both sides</th></tr>`
      + perRec.map((r, i) => `<tr${i === evRecIdx ? ' style="font-weight:600"' : ''}>`
        + `<td>${r.name}${i === evRecIdx ? ' &larr;' : ''}</td><td class="num">${n(r.durMin, 1)}</td>`
        + TYPES.map((t) => `<td class="num">${r.counts[t]}</td>`).join('')
        + `<td class="num">${r.n}</td>`
        + `<td class="num" style="color:var(--text-muted)">${r.sn}</td>`
        + `<td class="num" style="color:var(--text-muted)">${r.ss}</td></tr>`).join('')
      + `<tr><td><b>per minute, pooled</b></td><td class="num"><b>${n(dur, 1)}</b></td>`
      + TYPES.map((t) => `<td class="num"><b>${n(dur > 0 ? pooled[t] / dur : NaN)}</b></td>`).join('')
      + `<td class="num"><b>${n(dur > 0 ? pn / dur : NaN)}</b></td>`
      + `<td class="num" style="color:var(--text-muted)"><b>${n(dur > 0 ? sumSN / dur : NaN)}</b></td>`
      + `<td class="num" style="color:var(--text-muted)"><b>${n(dur > 0 ? sumSS / dur : NaN)}</b></td></tr></table>`;

    /*
     * The same block as percentages, as a table of its own rather than a second
     * number inside each cell of the one above.
     *
     * Two reasons it is separate. The counts table already carries fourteen
     * columns, and a "70 (63.64%)" in each would not fit the sheet at a
     * readable size; and the tables are read back out of the DOM as text for
     * the PDF, so two numbers in one cell arrive as one unsplittable token.
     *
     * Columns are the classes the figure renormalises over, so every row sums
     * to 100 and each cell is exactly the number printed in that bar. The last
     * row is the pooled group bar: summed from the counts, not averaged over
     * the recordings, which is the same choice the figure makes.
     */
    const pctRow = (counts, tot) => COMP_TYPES
      .map((t) => `<td class="num">${pct2(counts[t] || 0, tot)}</td>`).join('');
    const pooledCompTot = compTotOf(pooled);
    allTbl += `<table class="metrics" data-scope="all" style="margin-bottom:18px">
      <caption>Class composition (%) &mdash; as printed in the bars</caption>
      <tr><th>recording</th>`
      + COMP_TYPES.map((t) => `<th style="text-align:right;font-weight:400;font-size:11px">${swatch(t)}${t}</th>`).join('')
      + `<th style="text-align:right" title="Events in the figure for this recording: the denominator of its row.">n</th></tr>`
      + perRec.map((r, i) => `<tr${i === evRecIdx ? ' style="font-weight:600"' : ''}>`
        + `<td>${r.name}${i === evRecIdx ? ' &larr;' : ''}</td>`
        + pctRow(r.counts, compTotOf(r.counts))
        + `<td class="num">${compTotOf(r.counts)}</td></tr>`).join('')
      + `<tr><td><b>all ${perRec.length} recordings</b></td>`
      + COMP_TYPES.map((t) => `<td class="num"><b>${pct2(pooled[t] || 0, pooledCompTot)}</b></td>`).join('')
      + `<td class="num"><b>${pooledCompTot}</b></td></tr></table>`;
  } else { a._perRec = null; }

  // ---- composition figure: every recording, or just this one ----
  const renorm = (counts) => {
    let tot = 0;
    for (const t of COMP_TYPES) tot += counts[t] || 0;
    const pct = {};
    for (const t of COMP_TYPES) pct[t] = tot > 0 ? (100 * (counts[t] || 0)) / tot : 0;
    return { pct, n: tot };
  };
  const hereAsym = {};
  for (const t of TYPES) hereAsym[t] = 0;
  for (const e of evs) if (e.asym && e.asym.any) hereAsym[e.type] = (hereAsym[e.type] || 0) + 1;
  const compRows = ((a._perRec && a._perRec.length > 1)
    ? a._perRec.map((r) => ({ name: r.name, counts: r.counts, asym: r.asym }))
    : [{ name: a.label, counts: here.counts, asym: hereAsym }])
    .map((r) => ({ ...r, ...renorm(r.counts) }));
  /*
   * A pooled bar at the end of the same figure.
   *
   * Summed from the COUNTS, not averaged from the per-recording percentages:
   * averaging percentages weights a 40-event recording the same as a 400-event
   * one, which is a different quantity and not the one anybody means by "the
   * group". With the group bar beside the recordings that make it up, a
   * composition carried by one preparation is visible instead of having to be
   * worked out from two figures side by side.
   */
  if (a._perRec && a._perRec.length > 1) {
    const tot = {}, totAsym = {};
    for (const t of TYPES) { tot[t] = 0; totAsym[t] = 0; }
    for (const r of a._perRec) {
      for (const t of TYPES) {
        tot[t] += r.counts[t] || 0;
        totAsym[t] += (r.asym && r.asym[t]) || 0;
      }
    }
    compRows.push({ name: `all ${a._perRec.length} recordings`, counts: tot,
      asym: totAsym, group: true, ...renorm(tot) });
  }

  /*
   * Pooled asymmetry across every loaded recording. Reported as a percentage
   * rather than a count, because recordings differ in length and in event
   * count and the raw totals would be dominated by the longest one.
   */
  let groupAsym = null;
  if (a._perRec && a._perRec.length > 1) {
    const reasons = Object.fromEntries(ASYM_REASONS.map((r) => [r, 0]));
    const seg = new Map();
    // Pooled class x criterion, the same cross-tab as the per-recording one
    // but summed, so the group can be read on its own terms rather than by
    // eye across several per-recording tables.
    const byClass = {};
    const blank = () => ({ n: 0, any: 0,
      ...Object.fromEntries(ASYM_REASONS.map((r) => [r, 0])) });
    let nAsym = 0, nEv = 0, recsWith = 0;
    // Criterion COMBINATIONS, pooled. Each event is counted once, under the
    // exact set of criteria it met, so unlike the criterion totals these do
    // sum to the number of asymmetric events.
    const combos = {};
    const AEX = asymExcludedSet();
    for (const r of a._perRec) {
      // Re-tabulated per recording rather than summed from the stored tables,
      // so one code path serves both the excluded and the unexcluded case and
      // the two cannot drift apart.
      if (!r.chainAsym || !r.asymReasons) continue;
      const { table: AR2, perSeg } = asymSummary(r.evs, scheme().types, r.segNames, AEX);
      recsWith++;
      nAsym += AR2.nAsym; nEv += AR2.n;
      for (const k of ASYM_REASONS) reasons[k] += AR2.reasonCounts[k] || 0;
      for (const [cmb, cnt] of Object.entries(AR2.combos || {})) {
        combos[cmb] = (combos[cmb] || 0) + cnt;
      }
      for (const [cls, v] of Object.entries(AR2.byClass)) {
        const c = byClass[cls] || (byClass[cls] = blank());
        c.n += v.n; c.any += v.any;
        for (const k of ASYM_REASONS) c[k] += v[k] || 0;
      }
      // Already keyed by segment NAME, since recordings need not image the
      // same set.
      for (const [k, v] of perSeg) seg.set(k, (seg.get(k) || 0) + v);
    }
    // nEv === 0 means every class is excluded: the group figures would draw
    // empty axes, which read as "measured nothing" rather than "asked for
    // nothing". The single-recording block says so in words instead.
    if (recsWith > 0 && nEv > 0) {
      const order = [...seg.keys()].sort((x, y) => segOrder(x) - segOrder(y));
      groupAsym = { reasons, byClass, nAsym, nEv, recs: recsWith, combos,
        segLabels: order, segValues: order.map((k) => seg.get(k)) };
    }
  }

  const bleachNote = (a.bleach && a.bleach.length)
    ? `<div class="callout"><b>Baseline bleaching ${n(100 * Math.min(...a.bleach), 0)}–${n(100 * Math.max(...a.bleach), 0)}%</b>
       across ${a.bleach.length} ROIs in this file. ${a.dff
        ? 'Corrected by the rolling baseline before detection.'
        : '<b>Not corrected</b> — tick ΔF/F₀ unless this trace is already a ratio.'}</div>`
    : '';

  // A cell that never plateaued will still yield "events" once each trace is
  // normalised to its own range. Say so rather than letting the counts stand.
  // ---- asymmetry, reported on its own terms ----
  const X = a.asymCross && a.asymCross[evScheme];
  const CH = a.asymChance && a.asymChance[evScheme];
  let asymBlock = '';
  if (a.asymCount > 0 && X) {
    const rows = Object.entries(X).filter(([, v]) => v.with + v.without > 0);
    const rate = a.durMin > 0 ? a.asymCount / a.durMin : NaN;
    asymBlock = `
      <h3 style="margin:26px 0 2px;font-size:14px">Bilateral asymmetry —
        anterior-pair point measure</h3>
      <div class="hint" style="margin-bottom:10px">Measured at <b>${a.asymSeg || '?'}</b>,
        the most anterior segment live on both sides. A point event, not a span —
        it is drawn as a dot in the lanes above.</div>
      <div style="display:flex;gap:28px;flex-wrap:wrap;align-items:flex-start">
        <table class="metrics" data-scope="rec" style="width:auto;min-width:260px">
          <caption>Rate and side bias</caption>
          <tr><th>measure</th><th style="text-align:right">value</th></tr>
          <tr><td>events</td><td class="num">${a.asymCount}</td></tr>
          <tr><td>per minute</td><td class="num">${n(rate, 2)}</td></tr>
          <tr><td>left leads</td><td class="num">${a.asymSides.L || 0}</td></tr>
          <tr><td>right leads</td><td class="num">${a.asymSides.R || 0}</td></tr>
          <tr><td>side bias (L−R)/total</td><td class="num">${n(a.asymCount
            ? ((a.asymSides.L || 0) - (a.asymSides.R || 0)) / a.asymCount : NaN, 2)}</td></tr>
        </table>
        <table class="metrics" data-scope="rec" style="width:auto;min-width:430px">
          <caption>Chain events carrying a co-occurring asymmetry</caption>
          <tr><th>class</th><th style="text-align:right">with</th>
            <th style="text-align:right">without</th><th style="text-align:right">observed</th>
            <th style="text-align:right">chance</th><th style="text-align:right">ratio</th></tr>
          ${rows.map(([k, v]) => {
            const tot = v.with + v.without, obs = tot ? v.with / tot : NaN;
            const ch = CH ? CH[k] : NaN;
            const ratio = (Number.isFinite(obs) && Number.isFinite(ch) && ch > 0) ? obs / ch : NaN;
            return `<tr><td>${swatch(k)}${k}</td><td class="num">${v.with}</td>`
              + `<td class="num">${v.without}</td><td class="num">${n(100 * obs, 0)}%</td>`
              + `<td class="num" style="color:var(--text-muted)">${n(100 * ch, 0)}%</td>`
              + `<td class="num"><b>${n(ratio, 2)}</b></td></tr>`;
          }).join('')}
        </table>
      </div>
      <div class="callout"><b>Read the ratio, not the percentage.</b> At this
        asymmetry rate (${n(rate, 2)}/min) almost any event overlaps one by
        chance, so a raw "${n(100 * (rows[0] ? rows[0][1].with
          / Math.max(1, rows[0][1].with + rows[0][1].without) : 0), 0)}%" says more about
        the rate than about the class. The chance column is the same tagging
        after the asymmetry times are circularly shifted — their number and
        interval structure kept, any alignment to the chain destroyed. A ratio
        near 1 means co-occurrence is coincidence; above 1 means a real
        association. Co-occurrence uses the event's span widened by
        <b>asymWindow</b> (${a.params.asymWindow ?? 0} s), because asymmetry is
        measured anteriorly while a wave takes time to arrive.</div>`;
  }

  // ---- chain-based asymmetry: a property of each event, with its reason ----
  let chainAsymBlock = '';
  const AEXC = asymExcludedSet();
  const ASUM = a.chainAsym
    ? asymSummary(schemeEvents(a), scheme().types, a.segNames, AEXC) : null;
  const AR = ASUM ? ASUM.table : null;
  /*
   * CA keeps its original shape — perSegment as an array aligned to segNames —
   * so every figure below reads it exactly as before and only the numbers in
   * it reflect the exclusions.
   */
  const CA = a.chainAsym ? { ...a.chainAsym, n: AR.n, nAsym: AR.nAsym,
    reasonCounts: AR.reasonCounts,
    perSegment: (a.segNames || []).map((nm) => ASUM.perSeg.get(String(nm).toUpperCase()) || 0),
  } : null;
  if (CA && AR && AR.n === 0 && AEXC.size) {
    chainAsymBlock = `
      <h3 style="margin:26px 0 2px;font-size:14px">Bilateral asymmetry —
        within detected ${NET ? 'components' : 'chains'}</h3>
      <div class="callout"><b>Every class is excluded, so there is nothing to
        summarise.</b> Tick a class back on, or press <b>all</b> &mdash; the
        controls are above the trace figure &mdash; to bring the asymmetry
        figures back.</div>`;
  }
  if (CA && AR && AR.n > 0) {
    const pc = (v, d) => (d > 0 ? `${n((100 * v) / d, 0)}%` : '—');
    const rk = (r) => `<span title="${(ASYM_REASON_HELP[r] || '').replace(/"/g, '&quot;')}"
      style="border-bottom:1px dotted var(--border-strong);cursor:help">${r}</span>`;
    const combos = Object.entries(AR.combos).sort((x, y) => y[1] - x[1]);
    const classRows = Object.entries(AR.byClass).filter(([, v]) => v.n > 0);
    const prof = CA.perSegment || [];
    const topSeg = prof.length
      ? prof.map((v, i) => [v, i]).sort((x, y) => y[0] - x[0])[0] : null;
    chainAsymBlock = `
      <h3 style="margin:26px 0 2px;font-size:14px">Bilateral asymmetry —
        within detected ${NET ? 'components' : 'chains'}</h3>
      <div class="hint" style="margin-bottom:10px">Every
        ${NET ? 'component' : 'chain'} is tested on <b>four independent
        criteria</b>, and carries whichever of them fired. Asymmetric events are
        outlined in the asymmetry colour with a tick on the top edge in the lanes
        above. Sides are named as <b>left</b> and <b>right</b> regardless of
        which one drove detection.${NET ? ` Because a component already holds
        both sides, paired segment by segment through the symmetry links,
        <i>unilateral</i> is read off its membership rather than inferred by
        going back to the traces.` : ''}</div>
      ${a.asymRange ? `<div class="callout" style="margin:0 0 12px">
        <b>Tests restricted to ${a.asymRange}.</b> Segments posterior of
        ${a.asymRange.split('\u2013').pop()} took no part in any of the
        criteria &mdash; not as a difference, and not as a missing side either.
        Detection, chaining and classification still used every segment, so the
        classes below are unchanged; what changed is only which
        ${NET ? 'components' : 'chains'} count as asymmetric. An event whose
        only imbalance lay outside the range is counted here as
        <b>symmetric</b>.</div>` : ''}
      <div style="display:flex;gap:28px;flex-wrap:wrap;align-items:flex-start">
        <table class="metrics" data-scope="rec" style="width:auto;min-width:300px">
          <caption>Why the event was asymmetric</caption>
          <tr><th>criterion</th><th style="text-align:right">events</th>
            <th style="text-align:right">of all</th></tr>
          ${ASYM_REASONS.map((r) => `<tr><td>${rk(r)}</td>
            <td class="num">${AR.reasonCounts[r]}</td>
            <td class="num" style="color:var(--text-muted)">${pc(AR.reasonCounts[r], AR.n)}</td></tr>`).join('')}
          <tr><td><b>any criterion</b></td><td class="num"><b>${AR.nAsym}</b></td>
            <td class="num"><b>${pc(AR.nAsym, AR.n)}</b></td></tr>
          <tr><td>symmetric</td><td class="num">${AR.n - AR.nAsym}</td>
            <td class="num" style="color:var(--text-muted)">${pc(AR.n - AR.nAsym, AR.n)}</td></tr>
          <tr><td>${NET ? 'components' : 'chain events'} tested</td>
            <td class="num">${AR.n}</td><td></td></tr>
        </table>
        <table class="metrics" data-scope="rec" style="width:auto;min-width:330px">
          <caption>Side, over asymmetric events</caption>
          <tr><th>side</th><th style="text-align:right">events</th>
            <th style="text-align:right">of asymmetric</th></tr>
          <tr><td>left leads / is larger / reaches further</td>
            <td class="num">${AR.sideL}</td>
            <td class="num" style="color:var(--text-muted)">${pc(AR.sideL, AR.nAsym)}</td></tr>
          <tr><td>right</td><td class="num">${AR.sideR}</td>
            <td class="num" style="color:var(--text-muted)">${pc(AR.sideR, AR.nAsym)}</td></tr>
          <tr><td>mixed — criteria disagree</td><td class="num">${AR.sideMixed}</td>
            <td class="num" style="color:var(--text-muted)">${pc(AR.sideMixed, AR.nAsym)}</td></tr>
          <tr><td>side bias (L−R)/asymmetric</td>
            <td class="num" colspan="2" style="text-align:right">${n(AR.nAsym
              ? (AR.sideL - AR.sideR) / AR.nAsym : NaN, 2)}</td></tr>
        </table>
      </div>
      <table class="metrics" data-scope="rec" style="width:auto;min-width:520px;margin-top:14px">
        <caption>Criteria by event class</caption>
        <tr><th>class</th><th style="text-align:right">n</th>
          <th style="text-align:right">asymmetric</th>
          ${ASYM_REASONS.map((r) => `<th style="text-align:right">${rk(r)}</th>`).join('')}</tr>
        ${classRows.map(([k, v]) => `<tr><td>${swatch(k)}${k}</td>
          <td class="num">${v.n}</td>
          <td class="num"><b>${v.any}</b> <span style="color:var(--text-muted)">${pc(v.any, v.n)}</span></td>
          ${ASYM_REASONS.map((r) => `<td class="num">${v[r]}</td>`).join('')}</tr>`).join('')}
      </table>
      ${combos.length ? `<table class="metrics" data-scope="rec" style="width:auto;min-width:380px;margin-top:14px">
        <caption>Which criteria fire together</caption>
        <tr><th>combination</th><th style="text-align:right">events</th>
          <th style="text-align:right">of asymmetric</th></tr>
        ${combos.map(([k, v]) => `<tr><td>${k}</td><td class="num">${v}</td>
          <td class="num" style="color:var(--text-muted)">${pc(v, AR.nAsym)}</td></tr>`).join('')}
      </table>
      <div class="hint" style="margin-top:6px">The criteria are not
        independent of one another — a segment that fires on one side only
        usually drags <i>extent</i> with it — so this table, not the one above,
        is what says how many distinct kinds of asymmetry are present.</div>` : ''}
      <div class="plotwrap" style="margin-top:14px">
        <canvas class="plot" id="cv-ev-symsplit"></canvas></div>
      <div class="hint">Each bar spans the full axis, so what it shows is the
        split within that class and not how common the class is; the
        <code>n=</code> under each label is the class total, because a bar built
        on three events looks exactly like one built on ninety.</div>
      <div class="plotwrap" style="margin-top:14px">
        <canvas class="plot" id="cv-ev-asymtype"></canvas></div>
      <div class="hint">The criteria are independent tests and an event can
        meet several, so these bars sum to more than the number of asymmetric
        events; the combinations table above counts each event once.</div>
      <div class="plotwrap" style="margin-top:14px">
        <canvas class="plot" id="cv-ev-asymseg"></canvas></div>
      ${topSeg && topSeg[0] > 0 ? `<div class="callout">The profile counts, per
        segment, how many events were asymmetric <i>there</i>; an event whose
        only fault was reach is counted across the segments it occupied. The
        peak is at <b>${a.segNames[topSeg[1]] || topSeg[1]}</b>.</div>` : ''}
      <div class="callout"><b>No chance correction here, and none is needed.</b>
        The point measure above needs one because it asks whether two
        independently detected things coincide, which they sometimes will by
        accident. This asks whether one event was symmetric, which is a
        property of that event. A run in which the two sides are driven by the
        same command gives <b>0%</b> on every criterion.</div>`;
  }

  /*
   * Rolling dF/F0 and the prominence detector pull in opposite directions.
   * The rolling baseline exists to stop a level threshold drifting out of
   * range as the preparation bleaches; prominence is a LOCAL test and is
   * already immune to that, so the correction buys nothing and changes the
   * trace the Python threshold was derived from. Parity with the Python peak
   * set requires it off.
   */
  const dffClash = (a.params && a.params.detector === 'prominence' && a.dff)
    ? `<div class="callout warn"><b>&Delta;F/F&#8320; is on with the prominence
       detector.</b> Prominence is a local test, so it is already insensitive
       to bleaching — the rolling baseline buys nothing here and does change
       the trace the threshold is taken from, so the peak set will not match
       the Python pipeline. Turn &Delta;F/F&#8320; off for parity; leave it on
       only if you are deliberately comparing the two.</div>`
    : '';

  // ---- network-builder summary ----
  const netBlock = NET ? `
    <h3 style="margin:26px 0 2px;font-size:14px">Network components</h3>
    <div class="hint" style="margin-bottom:10px">Built on <b>peak time</b>, with
      propagation edges between adjacent segments of one side and symmetry edges
      between the two sides of one segment. A component spans both sides, so it
      is the whole bilateral event rather than one side of a wave.</div>
    <div style="display:flex;gap:28px;flex-wrap:wrap;align-items:flex-start">
      <table class="metrics" data-scope="rec" style="width:auto;min-width:260px">
        <caption>Graph</caption>
        <tr><th>measure</th><th style="text-align:right">value</th></tr>
        <tr><td>peaks (nodes)</td><td class="num">${NET.nodes}</td></tr>
        <tr><td>components</td><td class="num">${NET.components}</td></tr>
        <tr><td>multi-node</td><td class="num">${NET.components - NET.singleNode}</td></tr>
        <tr><td>single-node</td><td class="num">${NET.singleNode}</td></tr>
      </table>
      <table class="metrics" data-scope="rec" style="width:auto;min-width:320px">
        <caption>Components by class</caption>
        <tr><th>class</th><th style="text-align:right">n</th>
          <th style="text-align:right" title="Percent of every component in this recording, single-node and single-segment ones included — so the column sums to 100 and the set-aside classes are visible as a share rather than only as a count.">%</th></tr>
        ${Object.entries(NET.byClass).filter(([k]) => k !== 'single_node')
          .sort((x, y) => y[1] - x[1])
          .map(([k, v]) => `<tr><td><code>${k}</code></td><td class="num">${v}</td>`
            + `<td class="num">${pct2(v, NET.components)}</td></tr>`).join('')}
        <tr><td><code>single_node</code> <span style="color:var(--text-muted)">(excluded
          from the Python export)</span></td><td class="num">${NET.singleNode}</td>
          <td class="num">${pct2(NET.singleNode, NET.components)}</td></tr>
        <tr><td><b>all components</b></td><td class="num"><b>${NET.components}</b></td>
          <td class="num"><b>${pct2(NET.components, NET.components)}</b></td></tr>
      </table>
    </div>
    <div class="callout warn"><b>Symmetry tolerance and the frame interval.</b>
      A left/right pair exactly one frame apart sits precisely on a 0.2&nbsp;s
      tolerance at 5&nbsp;fps, so whether it links comes down to the last bit of
      a floating-point number. The same 654 peaks gave <b>88, 91 or 92</b>
      components depending only on whether the times were written as
      <code>i/5</code>, read back from Excel, or computed as
      <code>i&times;0.2</code>. This page compares with a small slack so the
      answer is a property of the data — and a tolerance that is not a multiple
      of the frame interval, such as <b>0.25&nbsp;s</b>, avoids the knife edge
      altogether.</div>` : '';


  // The two groupings classify by different rules, so the note explaining the
  // scheme has to follow the grouping and not just the scheme. Leaving the
  // onset-chainer wording up in network mode described criteria that were not
  // the ones applied.
  const schemeNote = NET
    ? (evScheme === 'fine'
      ? `<div class="callout">Classes come from the <b>network builder's</b> rules,
         not this page's. A component is a <b>propagation</b> only if its propagation
         edges agree on a direction, outnumber the simultaneous ones, and it lasts
         longer than ${n(a.params.burstDuration, 2)} s; a component whose extreme
         segments span the animal but which fails any of those is a
         <b>Full burst</b>, which is what makes that class mean "whole-animal extent
         without propagation" rather than "long event". Anything that does not span
         the animal is judged regionally against a4. Single-node components
         (${NET.singleNode}) are excluded, as in the Python export.</div>`
      : '')
    : evScheme === 'fine'
    ? `<div class="callout">An event counts as <b>propagating</b> only if its onset slope
       exceeds ${COMPOSITION_PARAMS.propSlope} s per segment <i>and</i> onset actually tracks
       segment index (R² ≥ ${COMPOSITION_PARAMS.propR2}); otherwise the segments fired together
       and it is a burst, not a wave. A single-segment event supports no direction claim and is
       left <b>Unclassified</b>. Hue is direction, lightness is extent.
       <b>Bilateral asymmetry is not a class here</b> — it is measured from the L−R difference
       and can co-occur with a wave, so it cannot sit in a mutually exclusive breakdown.
       ${a.asymCount} asymmetry events in this recording (${n(a.asymCount / a.durMin)}/min).</div>`
    : '';

  const silentNote = a.silent.some(Boolean)
    ? `<div class="callout warn"><b>${a.silent.filter(Boolean).length} of
      ${a.nSeg} segments carry no detectable signal</b> (${a.segNames.filter((s, i) => a.silent[i]).join(', ')})
      and were excluded. Propagation zones are taken from the remaining segments, so a wave is judged
      against the chain that is actually active.</div>`
    : '';

  const groupHead = compRows.length > 1
    ? `<h3 style="margin:30px 0 4px;font-size:14px">All ${compRows.length} recordings</h3>
       <div class="hint" style="margin-bottom:10px">Every file classified under the
       identical detection parameters above, so these are comparable.</div>`
    : `<h3 style="margin:30px 0 8px;font-size:14px">Composition</h3>`;

  // Order: what you are looking at first, then what it adds up to, then the
  // group. The trace is the evidence; everything below it is summary.
  $('ev-out').innerHTML = `
    ${CA ? asymClassControls(AEXC, AR ? AR.n : 0) : ''}
    <div class="plotwrap" style="margin-bottom:12px"><canvas class="plot" id="cv-ev"></canvas></div>
    ${bleachNote}
    ${silentNote}
    <h3 style="margin:22px 0 8px;font-size:14px">This recording</h3>
    <div style="display:flex;gap:28px;flex-wrap:wrap;align-items:flex-start">
      <table class="metrics" data-scope="rec" style="width:auto;min-width:320px">
        <caption>${a.label} — ${n(a.durMin, 1)} min</caption>
        <tr><th>class</th><th style="text-align:right">count</th>
          <th style="text-align:right" title="${PCT_TITLE}">%</th>
          <th style="text-align:right">per min</th></tr>
        ${TYPES.map((t) => `<tr${here.counts[t] === 0 ? ' style="color:var(--text-muted)"' : ''}>`
          + `<td>${swatch(t)}${t}</td><td class="num">${here.counts[t]}</td>`
          + `<td class="num">${COMP_TYPES.includes(t) ? pct2(here.counts[t], hereCompTot) : '—'}</td>`
          + `<td class="num">${n(a.durMin > 0 ? here.counts[t] / a.durMin : NaN)}</td></tr>`).join('')}
        <tr><td><b>total</b></td><td class="num"><b>${here.n}</b></td>
          <td class="num"><b>${pct2(hereCompTot, here.n)}</b></td>
          <td class="num"><b>${n(a.durMin > 0 ? here.n / a.durMin : NaN)}</b></td></tr>
      </table>
      <div style="flex:1;min-width:440px">
        <div class="toolbar" style="font-size:12px;margin-bottom:6px">
          <span style="color:var(--text-muted)">transitions</span>
          <label><select id="ev-tr-scope">
            <option value="one">this recording</option>
            <option value="all">all recordings pooled</option>
          </select></label>
        </div>
        <div class="plotwrap"><canvas class="plot" id="cv-ev-tr"></canvas></div>
    ${pdfPreview('ev-tables', 'Tables, as the report PDF carries them', `
    <div class="plotwrap"><canvas class="plot" id="cv-ev-tables-rec"></canvas></div>
    <div class="plotwrap" style="margin-top:12px">
      <canvas class="plot" id="cv-ev-tables-all"></canvas></div>`)}
    <h3 style="margin:26px 0 6px;font-size:14px">Methods, from these settings</h3>
    <div class="hint" style="margin-bottom:8px">Written from the parameters
      currently in use and redrawn whenever they change. It is the last section
      of the <b>Report PDF</b>, where it arrives as real text rather than as a
      picture of text.</div>
    <div class="plotwrap"><canvas class="plot" id="cv-ev-methods"></canvas></div>
      </div>
    </div>
    ${dffClash}
    ${netBlock}
    ${schemeNote}
    ${asymBlock}
    ${chainAsymBlock}
    ${groupHead}
    ${allTbl}
    <div class="toolbar" style="font-size:12px;margin-bottom:6px;align-items:flex-start">
      <span style="color:var(--text-muted);padding-top:3px">classes in the composition</span>
      <div style="display:flex;flex-wrap:wrap;gap:4px 14px;flex:1">
        ${TYPES.map((t) => `<label class="check" style="margin:0;white-space:nowrap">
          <input type="checkbox" class="ev-cls" data-cls="${t}"${excludedSet().has(t) ? '' : ' checked'}>
          <span style="color:var(--text-secondary)">${swatch(t)}${t}</span></label>`).join('')}
      </div>
    </div>

    ${excludedSet().size ? `<div class="callout"><b>${[...excludedSet()].join(', ')}
      excluded, and the remaining classes renormalised over the reduced total.</b>
      The events are still detected and still appear in the lanes, the counts
      table and the exported CSV — only the percentages below change.
      The transition matrix is built from chain events alone whatever is ticked
      here, so asymmetry never enters it.</div>` : ''}
    ${COMP_TYPES.some((t) => NON_EXCLUSIVE_TYPES.includes(t)) ? `<div class="callout">
      <b>Asymmetry is not mutually exclusive with the other classes.</b> It is
      measured from the left−right difference of one segment pair rather than
      from a chain, so an asymmetry event can coincide with a wave and the bars
      are not a partition. Untick it to get a composition that is.</div>` : ''}
    <div class="plotwrap"><canvas class="plot" id="cv-ev-comp"></canvas></div>
    ${groupAsym ? `
    <h3 style="margin:26px 0 2px;font-size:14px">Asymmetry pooled over all
      ${groupAsym.recs} recordings</h3>
    <div class="hint" style="margin-bottom:10px">Totals, not averages: every
      event from every loaded recording, classified under one set of
      parameters.</div>
    <table class="metrics" data-scope="all" style="width:auto;min-width:560px">
      <caption>Criteria by event class &mdash; all recordings</caption>
      <tr><th>class</th><th style="text-align:right">n</th>
        <th style="text-align:right">asymmetric</th>
        ${ASYM_REASONS.map((r) => `<th style="text-align:right">${r}</th>`).join('')}</tr>
      ${Object.entries(groupAsym.byClass).filter(([, v]) => v.n > 0)
        .map(([k, v]) => `<tr><td>${swatch(k)}${k}</td>
          <td class="num">${v.n}</td>
          <td class="num"><b>${v.any}</b>
            <span style="color:var(--text-muted)">${v.n ? n((100 * v.any) / v.n, 0) : 0}%</span></td>
          ${ASYM_REASONS.map((r) => `<td class="num">${v[r]}</td>`).join('')}</tr>`).join('')}
      <tr><td><b>all classes</b></td><td class="num"><b>${groupAsym.nEv}</b></td>
        <td class="num"><b>${groupAsym.nAsym}</b>
          <span style="color:var(--text-muted)">${groupAsym.nEv
            ? n((100 * groupAsym.nAsym) / groupAsym.nEv, 0) : 0}%</span></td>
        ${ASYM_REASONS.map((r) => `<td class="num"><b>${groupAsym.reasons[r]}</b></td>`).join('')}</tr>
    </table>
    ${(() => {
      /*
       * The same block as percentages: the two criterion figures, read as a
       * table instead of off a bar.
       *
       * Each row is divided by the CRITERIA MET in that class, not by its
       * events — which is what the bars divide, because the tests are
       * independent and one event can meet several. That is why a row sums to
       * 100 while the asymmetric-event count beside it is smaller than the
       * criteria met: the ratio between the two columns is how many criteria
       * the average asymmetric event in that class tripped.
       *
       * The last row is the pooled single-bar figure. Summed from the pooled
       * firings rather than averaged over the class rows, so a class with
       * three events does not weigh the same as one with a hundred.
       */
      const rows = Object.entries(groupAsym.byClass).filter(([, v]) => v.any > 0);
      if (!rows.length) return '';
      const met = (v) => ASYM_REASONS.reduce((acc, r) => acc + (v[r] || 0), 0);
      const totMet = ASYM_REASONS.reduce((acc, r) => acc + (groupAsym.reasons[r] || 0), 0);
      return `<table class="metrics" data-scope="all" style="width:auto;min-width:560px;margin-top:14px">
        <caption>Criteria by event class (%) &mdash; as printed in the bars${asymSuffix(a)}</caption>
        <tr><th>class</th>
          <th style="text-align:right" title="Asymmetric events in this class — the n beneath its bar.">asym events</th>
          <th style="text-align:right" title="Criteria met in this class: the denominator of its row, and larger than the event count because one event can meet several.">criteria met</th>
          ${ASYM_REASONS.map((r) => `<th style="text-align:right">${r}</th>`).join('')}</tr>
        ${rows.map(([k, v]) => { const m = met(v);
          return `<tr><td>${swatch(k)}${k}</td>
            <td class="num">${v.any}</td><td class="num">${m}</td>
            ${ASYM_REASONS.map((r) => `<td class="num">${pct2(v[r] || 0, m)}</td>`).join('')}</tr>`; }).join('')}
        <tr><td><b>all ${groupAsym.recs} recordings</b></td>
          <td class="num"><b>${groupAsym.nAsym}</b></td><td class="num"><b>${totMet}</b></td>
          ${ASYM_REASONS.map((r) => `<td class="num"><b>${pct2(groupAsym.reasons[r] || 0, totMet)}</b></td>`).join('')}</tr>
      </table>
      <div class="hint">Rows are the <b>Asymmetry criteria by event class</b>
        figure; the bottom row is the single pooled bar of <b>Asymmetry by
        criterion</b>. Both divide by criteria met, so each row closes at 100
        and the columns are shares of a mixture, never prevalences.</div>`;
    })()}
    ${(() => {
      const rows = Object.entries(groupAsym.combos || {}).sort((x, y) => y[1] - x[1]);
      if (!rows.length) return '';
      return `<table class="metrics" data-scope="all" style="width:auto;min-width:420px;margin-top:14px">
        <caption>Which criteria fire together &mdash; all recordings</caption>
        <tr><th>combination</th><th style="text-align:right">events</th>
          <th style="text-align:right">of asymmetric</th></tr>
        ${rows.map(([k, v]) => `<tr><td>${k}</td><td class="num">${v}</td>
          <td class="num" style="color:var(--text-muted)">${groupAsym.nAsym
            ? n((100 * v) / groupAsym.nAsym, 0) : 0}%</td></tr>`).join('')}
        <tr><td><b>all asymmetric events</b></td>
          <td class="num"><b>${rows.reduce((acc, [, v]) => acc + v, 0)}</b></td>
          <td class="num" style="color:var(--text-muted)">100%</td></tr>
      </table>
      <div class="hint">Each event counted <b>once</b>, under the exact set of
        criteria it met \u2014 so unlike the criterion columns in the table above,
        these do sum to the number of asymmetric events. This is the table to
        use when asking how many events were asymmetric <i>in a given way</i>;
        the one above answers how often each test fired.</div>`;
    })()}
    <div class="plotwrap" style="margin-top:14px">
      <canvas class="plot" id="cv-ev-symsplit-all"></canvas></div>
    <div class="hint">By event class rather than by recording, so the question is
      which kinds of event are asymmetric rather than which preparation was.
      Each bar spans the full axis; <code>n=</code> is that class's total across
      every recording, which is what says whether a high percentage rests on
      many events or on two.</div>
    <div class="plotwrap" style="margin-top:14px">
      <canvas class="plot" id="cv-ev-asymclass-all"></canvas></div>
    <div class="hint">Which criterion made each class asymmetric, as a share of
      the <i>criteria met</i> within that class &mdash; not of its events. Every
      event is tested on all four and may meet several, so the criteria met are
      what sums to 100&percnt;; <code>n=</code> is the number of asymmetric
      events those tests arose from. Read a bar as the mixture of asymmetry
      kinds within the class, not as how many events each kind accounts for
      &mdash; for that, the combinations table in the single-recording view
      counts each event once.</div>

    <div class="plotwrap" style="margin-top:18px">
      <canvas class="plot" id="cv-ev-asymcomp-all"></canvas></div>
    <div class="hint">The asymmetric events alone, pooled into one bar in the
      same form as the composition figure above &mdash; of every asymmetric
      event in the set, what share was each class. Note that this follows class
      prevalence as much as asymmetry: a class that is half the recording will
      be a large share here even if it is no more asymmetric than the rest. The
      split figure above is what says which classes are <i>disproportionately</i>
      asymmetric.</div>

    <div class="plotwrap" style="margin-top:18px">
      <canvas class="plot" id="cv-ev-asymcrit-all"></canvas></div>
    <div class="hint">All of the asymmetry in the set divided among the four
      criteria, ignoring class. The denominator is the number of
      <b>criteria met</b>, not of events, because an event can meet several;
      the label beneath gives both, so the ratio between them says how many
      criteria an average asymmetric event tripped.</div>

    <div class="plotwrap" style="margin-top:16px">
      <canvas class="plot" id="cv-ev-asymtype-all"></canvas></div>
    <div class="plotwrap" style="margin-top:14px">
      <canvas class="plot" id="cv-ev-asymseg-all"></canvas></div>
    <div class="hint">These two as a percentage of the ${groupAsym.nAsym}
      asymmetric events, because recordings differ in length and in event count
      &mdash; raw totals would mostly report which recording was longest.</div>` : ''}`;

  for (const cb of document.querySelectorAll('.ev-acls')) {
    cb.addEventListener('change', (e) => {
      const t = e.target.dataset.cls;
      if (e.target.checked) asymExcludedSet().delete(t); else asymExcludedSet().add(t);
      renderEvents();
    });
  }
  if ($('ev-acls-all')) {
    $('ev-acls-all').addEventListener('click', () => {
      asymExcludedSet().clear(); renderEvents();
    });
  }
  if ($('ev-acls-none')) {
    $('ev-acls-none').addEventListener('click', () => {
      // Everything out, so the next tick is a deliberate choice of one class
      // to look at rather than a hunt through nine boxes.
      const ex = asymExcludedSet();
      for (const t of scheme().types) ex.add(t);
      renderEvents();
    });
  }

  for (const cb of document.querySelectorAll('.ev-cls')) {
    cb.addEventListener('change', (e) => {
      const t = e.target.dataset.cls;
      if (e.target.checked) excludedSet().delete(t); else excludedSet().add(t);
      renderEvents();
    });
  }

  if (CA && $('cv-ev-asymseg')) {
    const segLab = a.segNames || (CA.perSegment || []).map((_, i) => String(i));
    /*
     * Untested segments are REMOVED rather than drawn at zero. A zero bar is a
     * measurement — "looked here, found none" — and a segment the restriction
     * excluded was never looked at. Leaving them in would make a restricted
     * run read as a strongly anterior result.
     */
    const keep = segLab.map((nm, i) => [nm, (CA.perSegment || [])[i] || 0])
      .filter(([nm]) => !a.asymRange || asymSegKept(a, nm));
    drawBars($('cv-ev-asymseg'), {
      labels: keep.map(([nm]) => nm),
      values: keep.map(([, v]) => v),
      title: `Where along the chain asymmetry occurs — ${a.label}`
        + asymSuffix(a),
      yLabel: 'asymmetric events',
      // The thoracic segments are usually what the question is about, so their
      // labels are emphasised rather than the figure being cropped to them.
      // Cropping would hide an abdominal result that contradicts the
      // expectation, which is the result worth seeing.
      highlight: ['T1', 'T2', 'T3'],
    });
  }

  if (AR && $('cv-ev-symsplit')) {
    // Only classes that actually occurred: an empty bar for a class with no
    // events says nothing and crowds out the ones that do.
    const rows = Object.entries(AR.byClass).filter(([, v]) => v.n > 0);
    /*
      * Symmetric below in full tone, asymmetric above in the pale tone. The
      * symmetric events are the bulk of most classes, so the class colour
      * carries the body of the bar and the asymmetric share reads as a band
      * off the top edge, where the eye compares it across classes against a
      * common line.
      */
    drawSplitBars($('cv-ev-symsplit'), {
      labels: rows.map(([k]) => k),
      lower: rows.map(([, v]) => v.n - v.any),
      upper: rows.map(([, v]) => v.any),
      colours: rows.map(([k]) => COL[k] || '--evc-none'),
      title: `Symmetric and asymmetric events by class \u2014 ${a.label}`
        + asymSuffix(a),
      yLabel: '% of events in class', asPercent: true,
      lowerName: 'symmetric', upperName: 'asymmetric', labelPart: 'upper',
    });
  }
  if (AR && $('cv-ev-asymtype')) {
    drawBars($('cv-ev-asymtype'), {
      labels: ASYM_REASONS,
      values: ASYM_REASONS.map((r) => AR.reasonCounts[r] || 0),
      title: `Why events were asymmetric \u2014 ${a.label}`
        + asymSuffix(a),
      yLabel: 'events meeting the criterion',
    });
  }

  drawComposition($('cv-ev-comp'), {
    rows: compRows, types: COMP_TYPES, colours: COL,
    title: compRows.length > 1
      ? 'Classification composition by recording, and over the group (%)'
      : `Classification composition — ${a.label} (%)`,
  });

  if (groupAsym && $('cv-ev-symsplit-all')) {
    const rows = Object.entries(groupAsym.byClass).filter(([, v]) => v.n > 0);
    drawSplitBars($('cv-ev-symsplit-all'), {
      labels: rows.map(([k]) => k),
      lower: rows.map(([, v]) => v.n - v.any),
      upper: rows.map(([, v]) => v.any),
      colours: rows.map(([k]) => COL[k] || '--evc-none'),
      title: `Symmetric and asymmetric events by class — all ${groupAsym.recs} recordings`
        + asymSuffix(a),
      yLabel: '% of events in class', asPercent: true,
      lowerName: 'symmetric', upperName: 'asymmetric', labelPart: 'upper',
    });
  }
  if (groupAsym && $('cv-ev-asymclass-all')) {
    const rows = Object.entries(groupAsym.byClass).filter(([, v]) => v.any > 0);
    const inks = criterionColours();
    /*
     * Normalised to criterion FIRINGS, not to events. The tests are
     * independent and one event can meet several, so a class's firings sum to
     * more than its asymmetric events — dividing by events would give bars
     * over 100%. What this figure answers is therefore "of the asymmetry
     * present in this class, how much is of each kind", and the per-class
     * asymmetric count is printed beneath so the mixture is never read as a
     * prevalence.
     */
    drawStacked100($('cv-ev-asymclass-all'), {
      labels: rows.map(([k]) => k),
      totals: rows.map(([, v]) => v.any),
      series: ASYM_REASONS.map((r, i) => ({
        name: r, colour: inks[i], values: rows.map(([, v]) => v[r] || 0),
      })),
      title: `Asymmetry criteria by event class — all ${groupAsym.recs} recordings`
        + asymSuffix(a),
      yLabel: '% of criteria met in class',
    });
  }
  /*
   * The two pooled bars, in the same stacked form as the composition figure so
   * they can sit beside it in a figure plate: one bar, the full class legend,
   * the same geometry. They answer different questions from the per-class
   * figures above — "what is the asymmetric population made of" rather than
   * "which classes are asymmetric" — and both normalise to 100%.
   */
  if (groupAsym && $('cv-ev-asymcomp-all')) {
    const d = groupAsym.nAsym || 1;
    const pct = {};
    for (const [k, v] of Object.entries(groupAsym.byClass)) {
      if (v.any > 0) pct[k] = (100 * v.any) / d;
    }
    drawComposition($('cv-ev-asymcomp-all'), {
      rows: [{ name: `all ${groupAsym.recs} recordings`, n: groupAsym.nAsym, pct }],
      types: COMP_TYPES, colours: COL, labelMode: 'full',
      title: `Asymmetric events by class — all ${groupAsym.recs} recordings`
        + asymSuffix(a),
      yLabel: 'percent of asymmetric events (%)',
    });
  }
  if (groupAsym && $('cv-ev-asymcrit-all')) {
    const inks = criterionColours();
    const tot = ASYM_REASONS.reduce((acc, r) => acc + (groupAsym.reasons[r] || 0), 0);
    const pct = {}, colmap = {};
    ASYM_REASONS.forEach((r, i) => {
      colmap[r] = inks[i];
      if (tot) pct[r] = (100 * (groupAsym.reasons[r] || 0)) / tot;
    });
    drawComposition($('cv-ev-asymcrit-all'), {
      rows: [{ name: `all ${groupAsym.recs} recordings`, n: tot,
        // Both numbers, because neither alone is the whole story: the tests
        // are what the bar divides, the events are what they were run on.
        nText: `${groupAsym.nAsym} events \u00b7 ${tot} criteria met`, pct }],
      types: ASYM_REASONS, colours: colmap, labelMode: 'full',
      title: `Asymmetry by criterion — all ${groupAsym.recs} recordings`
        + asymSuffix(a),
      yLabel: 'percent of criteria met (%)',
    });
  }
  if (groupAsym && $('cv-ev-asymtype-all')) {
    const d = groupAsym.nAsym || 1;
    drawBars($('cv-ev-asymtype-all'), {
      labels: ASYM_REASONS,
      values: ASYM_REASONS.map((r) => Math.round((100 * groupAsym.reasons[r]) / d)),
      title: `Why events were asymmetric — all ${groupAsym.recs} recordings `
        + `(% of ${groupAsym.nAsym} asymmetric events`
        + asymSuffix(a, true) + ')',
      yLabel: '% of asymmetric events',
    });
  }
  if (groupAsym && $('cv-ev-asymseg-all')) {
    const d = groupAsym.nAsym || 1;
    const keep = groupAsym.segLabels
      .map((nm, i) => [nm, groupAsym.segValues[i] || 0])
      .filter(([nm]) => !a.asymRange || asymSegKept(a, nm));
    drawBars($('cv-ev-asymseg-all'), {
      labels: keep.map(([nm]) => nm),
      values: keep.map(([, v]) => Math.round((100 * v) / d)),
      title: `Where along the chain asymmetry occurs — all ${groupAsym.recs} recordings `
        + `(% of ${groupAsym.nAsym} asymmetric events`
        + asymSuffix(a, true) + ')',
      yLabel: '% of asymmetric events',
      highlight: ['T1', 'T2', 'T3'],
    });
  }

  // ---- traces with the classification above them ----
  if (a.t && a.M) {
    const span = Number($('ev-span').value) || 0;
    const full = a.t[a.t.length - 1] - a.t[0];
    if (!a.ranges) {
      // One scale per row across BOTH sides, so a left/right amplitude
      // difference shows as a difference rather than being scaled away.
      a.ranges = a.M.map((x, i) => {
        const both = a.Mright && a.Mright[i]
          ? Float64Array.from([...x, ...a.Mright[i]]) : Float64Array.from(x);
        const s = both.sort();
        const q = (f) => s[Math.min(s.length - 1, Math.max(0, Math.round(f * (s.length - 1))))];
        return [q(0.02), q(0.995)];
      });
    }
    const sl = $('ev-start'); const sn = $('ev-span-note');
    let t = a.t, M = a.M, MR = a.Mright, perSeg = a.bursts, shown = evs, winNote = '';
    let perSegL = a.burstsL || null, perSegR = a.burstsR || null;
    /*
     * Resolve the window. An explicit from/to wins; otherwise the span preset
     * and slider. Values are clamped into the recording and swapped if
     * reversed rather than refused: a typo in a number box should not make the
     * figure vanish, and a window of zero width would.
     */
    const lo0 = a.t[0], hi0 = a.t[a.t.length - 1];
    let win = null;
    if (evWin) {
      let f = evWin.from === null || !Number.isFinite(evWin.from) ? lo0 : evWin.from;
      let g = evWin.to === null || !Number.isFinite(evWin.to) ? hi0 : evWin.to;
      if (g < f) { const sw = f; f = g; g = sw; }
      f = Math.max(lo0, Math.min(f, hi0));
      g = Math.max(lo0, Math.min(g, hi0));
      if (g - f < 1e-6) g = Math.min(hi0, f + Math.max(1, (hi0 - lo0) / 100));
      if (g - f < full - 1e-9) win = [f, g];
    } else if (span > 0 && span < full) {
      const f = lo0 + evWinStart * (full - span);
      win = [f, f + span];
    }
    if (win) {
      sl.disabled = !!evWin;
      const [t0, t1] = win;
      let i0 = 0, i1 = a.t.length - 1;
      while (i0 < a.t.length - 1 && a.t[i0] < t0) i0++;
      while (i1 > i0 && a.t[i1] > t1) i1--;
      t = a.t.slice(i0, i1 + 1);
      M = a.M.map((x) => x.slice(i0, i1 + 1));
      MR = a.Mright ? a.Mright.map((x) => x.slice(i0, i1 + 1)) : null;
      perSeg = a.bursts.map((bs) => bs.filter((b) => b.off >= t0 && b.on <= t1));
      const winBursts = (p2) => (p2 ? p2.map((bs) => bs.filter((b) => b.off >= t0 && b.on <= t1)) : null);
      perSegL = winBursts(perSegL); perSegR = winBursts(perSegR);
      shown = evs.filter((e) => (e.t1 ?? e.t0) >= t0 && e.t0 <= t1);
      winNote = ` · ${t0.toFixed(0)}–${t1.toFixed(0)} s of ${full.toFixed(0)} s`;
      sn.textContent = `${shown.length} of ${evs.length} events in view`
        + (evWin ? ` · window ${t0.toFixed(1)}–${t1.toFixed(1)} s` : '');
      // Show back what was actually used, so a clamped or swapped entry is
      // visible rather than silently different from what was typed.
      if (evWin) { $('ev-from').value = t0.toFixed(1); $('ev-to').value = t1.toFixed(1); }
    } else {
      sl.disabled = true;
      sn.textContent = evWin ? 'whole recording' : '';
    }
    /*
     * Lane list, built per measure rather than fixed.
     *
     * Two failures to avoid, both of which the fixed list produced. A lane
     * labelled "Asymmetry" drawn EMPTY because the point measure was switched
     * off reads as "no asymmetry was found" — the strongest possible false
     * negative, and exactly what it looked like. And the chain measure's
     * result was only ever a mark on the event block, which at 800 s across
     * 950 px is a few pixels: correct, and invisible.
     *
     * So: the point lane appears only when the point measure ran, and the
     * chain measure gets a lane of its own, drawn as spans aligned with the
     * events they belong to. That is a readable summary of a property of
     * those events, not a claim that they are separate occurrences.
     */
    const laneTypes = TYPES.filter((ty) => ty !== ASYM || a.asymCount > 0);
    /*
     * The figure obeys the class exclusion as well as the tables do.
     *
     * `asym` is blanked on an excluded class rather than the events being
     * dropped: they were still detected and still classified, so they keep
     * their own lane and their own marks — what goes is the asymmetry
     * annotation, the hollow outline and the row in the asymmetry lane. A
     * figure that still showed them while every table below had recomputed
     * without them would be the one thing on the page disagreeing with the
     * rest, and it is the part people lift into a slide.
     */
    const AX = asymExcludedSet();
    let shownA = AX.size
      ? shown.map((e) => (e.asym && AX.has(e.type) ? { ...e, asym: null } : e))
      : shown;
    let laneEvents = shownA;
    const laneCols = { ...COL };
    if (CA && CA.nAsym > 0) {
      laneTypes.push(CHAIN_ASYM_LANE);
      laneCols[CHAIN_ASYM_LANE] = '--evc-asym';
      // One letter per criterion, in the order the criteria are defined, so
      // the code reads the same way every time: u+l is always unilateral then
      // lag, never lag then unilateral.
      const codeOf = (x) => ASYM_REASONS.filter((r) => x.reasons.includes(r))
        .map((r) => r[0]).join('+');
      laneEvents = shownA.concat(shownA.filter((e) => e.asym && e.asym.any)
        .map((e) => ({ ...e, type: CHAIN_ASYM_LANE,
          code: evAsymCode ? codeOf(e.asym) : null })));
    }
    const evGeo = drawTracesWithEvents($('cv-ev'), {
      t, M, Mright: MR, segNames: a.segNames, events: laneEvents, perSeg,
      perSegL, perSegR, ranges: a.ranges, yMode: evYScale, peakR: evPeakR,
      network: a.graph || null, edgeW: (evEdges && a.graph) ? evEdgeW : 0,
      spanMode: evSpanMode,
      types: laneTypes, colours: laneCols,
      // Components are naturally one-per-event marks; onset chains are read
      // for their extent as much as their count, so they stay as blocks unless
      // asked otherwise.
      marker: evMarker === 'auto' ? (NET ? 'dot' : 'block') : evMarker,
      unit: (() => {
        const base = a.isCSV
          ? (a.dff ? (a.dffPercent ? '\u0394F/F\u2080 (%)' : '\u0394F/F\u2080') : 'intensity')
          : 'membrane potential';
        // On a shared scale the scale bar carries the magnitude, so the axis
        // label must not still claim the rows are individually normalised.
        return evYScale === 'shared' ? `${base} (shared scale)`
          : `${base} (each row scaled to its own range)`;
      })(),
      // The bare unit, for the scale bar and the per-row spans. `unit` above
      // is a sentence for the axis; printing that beside a number gives a
      // label longer than the plot it annotates.
      unitShort: a.isCSV
        ? (a.dff ? (a.dffPercent ? '%' : '\u0394F/F\u2080') : 'a.u.') : 'mV',
      title: `${a.label} — classification above, traces below · ${a.sideLabel}${winNote}`,
    });
    if (evGeo) {
      EVW.sync(evGeo.t0, evGeo.t1, lo0, hi0);
      attachPlotZoom($('cv-ev'), evGeo, EVW);
    }
  } else {
    drawEventRaster($('cv-ev'), {
      events: evs, t0: 0, t1: a.durMin * 60, types: TYPES,
      colours: COL, title: `motor events — ${a.label}`,
    });
  }

  // ---- transition matrix, this recording or pooled ----
  const trSel = $('ev-tr-scope');
  const canPool = !!(a.all && a.all.filter((r) => !r.error).length > 1);
  trSel.querySelector('option[value="all"]').disabled = !canPool;
  if (!canPool) evTrScope = 'one';
  trSel.value = evTrScope;
  trSel.addEventListener('change', (e) => { evTrScope = e.target.value; renderEvents(); });

  // CHAIN EVENTS ONLY. Asymmetry is a point event measured from one segment
  // pair, and leaving it in the sequence put it BETWEEN successive chain
  // events and broke their adjacency — on a run where it was half the list,
  // `posterior burst -> anterior burst` read as 1 when it was 14. The matrix
  // was measuring what happened to be next in a mixed list, not which program
  // follows which.
  const chainTypes = TYPES.filter((t) => t !== ASYM);
  const chainOf = (list) => list.filter((e) => e.type !== ASYM);
  let T, trTitle;
  if (evTrScope === 'all' && canPool) {
    const seqs = a.all.filter((r) => !r.error)
      .map((r) => chainOf(evScheme === 'fine' ? r.fineEvents : r.events));
    T = transitionMatrixPooled(seqs, chainTypes);
    trTitle = `transitions — ${seqs.length} recordings pooled (n = ${T.total})`;
  } else {
    T = transitionMatrix(chainOf(evs), chainTypes);
    trTitle = `transitions — this recording (n = ${T.total})`;
  }
  drawTransition($('cv-ev-tr'), { T, colours: COL, title: trTitle });

  /*
   * The tab's counts tables, redrawn for the export.
   *
   * Read back out of the DOM for the same reason the peak-metrics ones are:
   * the tables on screen already carry every filter and scheme choice in
   * play, and rebuilding them for the PDF would be a second implementation
   * free to disagree with the first.
   */
  if ($('cv-ev-tables-rec')) {
    try {
      const byScope = { rec: [], all: [] };
      for (const el of document.querySelectorAll('#ev-out table')) {
        const cap = el.querySelector('caption');
        const trs = [...el.querySelectorAll('tr')];
        if (!trs.length) continue;
        const cells = (tr) => [...tr.children]
          .map((c) => c.textContent.replace(/\s+/g, ' ').trim());
        const headRow = trs.find((tr) => tr.querySelector('th'));
        const headers = headRow ? cells(headRow) : [];
        const rows = trs.filter((tr) => tr !== headRow && tr.querySelector('td')).map(cells);
        if (!rows.length) continue;
        const nums = headers.map((_, c) => rows.every((r) => !r[c]
          || /^[\u2212-]?[\d.,]+%?\*?$/.test(r[c]) || r[c] === '\u2014'))
          .map((ok, c) => (ok ? c : -1)).filter((c) => c >= 0);
        const scope = el.dataset.scope === 'all' ? 'all' : 'rec';
        byScope[scope].push({
          caption: cap ? cap.textContent.replace(/\s+/g, ' ').trim() : '',
          headers, rows, nums });
      }
      /*
       * Split by what the numbers describe, and titled with it.
       *
       * One undifferentiated block of tables left the reader to work out from
       * the captions alone which were this recording and which were the whole
       * set — and those two readings of the same class name are very different
       * claims. The per-recording ones travel with that recording's figures;
       * the set-wide ones wait for the end.
       */
      const recName = (a && a.label) ? a.label : 'this recording';
      drawTables($('cv-ev-tables-rec'),
        { tables: byScope.rec, title: `Tables \u2014 ${recName}` });
      if ($('cv-ev-tables-all')) {
        const nAll = (a && a.all) ? a.all.filter((r) => !r.error).length : 0;
        drawTables($('cv-ev-tables-all'), { tables: byScope.all,
          title: nAll > 1 ? `Tables \u2014 all ${nAll} recordings pooled`
            : 'Tables \u2014 all recordings' });
      }
    } catch (e) { console.error('event tables failed to render', e); }
  }

  // Last, because it reports on everything above it.
  if ($('cv-ev-methods')) {
    try {
      drawMethods($('cv-ev-methods'), { blocks: buildMethodsBlocks(a) });
    } catch (e) {
      console.error('methods section failed to render', e);
    }
  }
}

/** S.lesions is kept as strings so it survives the URL; parse on demand. */
function setTab(id) {
  document.querySelectorAll('.pane').forEach((p) => p.classList.toggle('active', p.id === `pane-${id}`));
  document.querySelectorAll('.tabbar button').forEach((b) => b.classList.toggle('active', b.dataset.tab === id));
  if (id === 'events') { eventsHost(); if (evResult) renderEvents(); return; }
  if (id === 'peakmet') { renderPeakMetrics(); return; }
  if (id === 'docs') { addDocFigureExports(); return; }
}

// ------------------------------------------------------------------ init
export function init() {
  /*
   * A settings link is restored AFTER the Events tab is built, because the
   * controls it writes into are created there — restored before, it found
   * none of them and applied nothing. Nothing has been imported at page load,
   * so this cannot trigger a run on the defaults first.
   */
  eventsHost();
  const fromLink = location.hash.length > 1 ? decodeState(location.hash.slice(1)) : 0;
  if (fromLink) syncDetectorUI();

  document.querySelectorAll('.tabbar button').forEach((b) => {
    b.addEventListener('click', () => setTab(b.dataset.tab));
  });

  /*
   * Links from a working tab into the Documentation. A plain #anchor does
   * nothing while the docs pane is hidden, so the tab is switched first and
   * the heading scrolled to afterwards — otherwise the link looks broken,
   * which is worse than no link at all.
   */
  document.addEventListener('click', (e) => {
    const a = e.target.closest('a[data-doc]');
    if (!a) return;
    e.preventDefault();
    setTab('docs');
    const el = $(a.dataset.doc);
    if (el) requestAnimationFrame(() => el.scrollIntoView({ block: 'start' }));
  });

  // One delegated listener: the collapsed sections are rebuilt on every render.
  document.addEventListener('click', (e) => {
    const b = e.target.closest && e.target.closest('.pdfprev-toggle');
    if (!b) return;
    const w = b.parentElement;
    const open = w.classList.toggle('open');
    b.setAttribute('aria-expanded', String(open));
    if (open) pdfPrevOpen.add(w.dataset.key); else pdfPrevOpen.delete(w.dataset.key);
  });
  if ($('ev-params')) $('ev-params').addEventListener('click', exportParams);
  if ($('ev-params-in')) {
    $('ev-params-in').addEventListener('click', importParams);
  }
  if ($('file-params')) {
    $('file-params').addEventListener('change', (e) => {
      const f = e.target.files[0];
      // Cleared so choosing the same file again still fires `change`.
      e.target.value = '';
      if (f) loadSettingsFile(f);
    });
  }
  if ($('copy-link')) {
    $('copy-link').addEventListener('click', () => {
      const url = `${location.origin}${location.pathname}#${encodeState()}`;
      location.hash = encodeState();
      navigator.clipboard?.writeText(url).then(
        () => { $('status').textContent = 'link copied — reproduces these settings'; },
        () => { $('status').textContent = 'settings are in the address bar'; });
    });
  }

  // theme
  const applyTheme = (t) => {
    if (t) document.documentElement.setAttribute('data-theme', t);
    else document.documentElement.removeAttribute('data-theme');
    try { localStorage.setItem('ca-events-theme', t || ''); } catch (e) { /* private mode */ }
    if (evResult && $('cv-ev')) renderEvents();
  };
  let theme = '';
  try { theme = localStorage.getItem('ca-events-theme') || ''; } catch (e) { /* ignore */ }
  if (theme) applyTheme(theme);
  $('theme').addEventListener('click', () => {
    const cur = document.documentElement.getAttribute('data-theme');
    const isDark = cur ? cur === 'dark' : window.matchMedia('(prefers-color-scheme: dark)').matches;
    applyTheme(isDark ? 'light' : 'dark');
  });

  // docs nav
  document.querySelectorAll('.docs-nav a').forEach((a) => {
    a.addEventListener('click', (ev) => {
      ev.preventDefault();
      const t = document.getElementById(a.getAttribute('href').slice(1));
      if (t) t.scrollIntoView({ behavior: 'smooth', block: 'start' });
    });
  });

  let rt = null;
  window.addEventListener('resize', () => { clearTimeout(rt); rt = setTimeout(() => {
    if (evResult && $('cv-ev')) renderEvents();
  }, 180); });

  $('status').textContent = fromLink
    ? `${fromLink} settings restored from the link — import a recording`
    : 'ready — press Import recordings and choose one or more CSV files';
}

// ===========================================================================
// Peak metrics tab
// ===========================================================================

/**
 * The metrics the sheet can plot, and how each is read.
 *
 * `from` pulls the value off a tagged peak. `needsWhole` marks the metrics
 * that a truncated peak has no honest value for: when the signal had not
 * returned to the 30% threshold before the next event began, the decay was
 * never observed, so a duration is not a short duration but an unmeasured one.
 * Those peaks are dropped from exactly those metrics and kept for the rest,
 * because the amplitude of a truncated peak is perfectly sound.
 */
/**
 * The signal's unit, as the import left it.
 *
 * Read from the result rather than stored on the metric, because the same
 * metric is in different units depending on how the file was brought in —
 * raw camera counts, a fraction, or a percentage — and a label fixed at
 * definition time would be wrong for two of the three.
 */
function pmSignalUnit() {
  const a = evResult;
  if (!a) return 'a.u.';
  if (!a.dff) return 'a.u.';
  return a.dffPercent ? '% \u0394F/F\u2080' : '\u0394F/F\u2080';
}

/**
 * A metric's label: the signal unit, and the interval it was measured over.
 *
 * The times are NOT measured over the whole event. Onset and offset are the
 * 30% crossings, so a rise time covers 30→100% of the climb, a decay 100→30%
 * of the fall, and a duration is a width at 30% height rather than at the
 * foot. The amplitude is the full 0→100%.
 *
 * That mismatch is the lab's Python convention and is kept deliberately, so
 * these numbers stay comparable with results from it — but a reader cannot
 * guess it from a panel headed "Rise time", and a rate whose amplitude and
 * time span different fractions of the event is exactly the sort of thing that
 * gets misread into a methods section. So the panels say it.
 */
function pmLabel(met) {
  const u = pmSignalUnit();
  switch (met.key) {
    case 'amplitude': return `Amplitude 0\u2013100% (${u})`;
    case 'value': return `Peak value (${u})`;
    case 'duration': return 'Duration at 30% (s)';
    case 'riseTime': return 'Rise time 30\u2013100% (s)';
    case 'decayTime': return 'Decay time 100\u201330% (s)';
    case 'riseRate': return `Rise rate 30\u2013100% (${u}/s)`;
    case 'fallRate': return `Fall rate 100\u201330% (${u}/s)`;
    default: return met.label;
  }
}

const PM_METRICS = [
  { key: 'amplitude', label: 'Amplitude', unit: '', from: (r) => r.m.amplitude },
  { key: 'duration', label: 'Duration (s)', unit: 's', needsWhole: true,
    from: (r) => r.m.duration },
  { key: 'riseTime', label: 'Rise time (s)', unit: 's', from: (r) => r.m.riseTime },
  { key: 'decayTime', label: 'Decay time (s)', unit: 's', needsWhole: true,
    from: (r) => r.m.decayTime },
  { key: 'value', label: 'Peak value', unit: '', from: (r) => r.m.value },
  /*
   * Rates: the height climbed over the time taken to climb it.
   *
   * Both use the 30\u2013100% part of the amplitude, because that is the
   * stretch the rise and decay times measure. Dividing the full 0\u2013100%
   * amplitude by a 30\u2013100% time \u2014 which is what this did until the
   * mismatch was noticed \u2014 gives a number about 1.43x steeper than any
   * slope present on the trace. Comparisons were unaffected, the constant
   * being the same for every peak, but the figure could not be described as a
   * slope without being wrong.
   *
   * Both inherit the truncation rule of
   * the time they divide by: a rise rate needs a measured onset, a fall rate
   * needs a measured offset, and a peak whose decay was cut short by the next
   * event has neither a fall time nor a fall rate — only an unmeasured one.
   */
  { key: 'riseRate', label: 'Rise rate (per s)', unit: '/s',
    from: (r) => (r.m.riseTime > 0
      ? (r.m.ampTraversed ?? r.m.amplitude * 0.7) / r.m.riseTime : null) },
  { key: 'fallRate', label: 'Fall rate (per s)', unit: '/s', needsWhole: true,
    from: (r) => (r.m.decayTime > 0
      ? (r.m.ampTraversed ?? r.m.amplitude * 0.7) / r.m.decayTime : null) },
  { key: 'prevInterval', label: 'Interval to previous peak (s)', unit: 's',
    from: (r) => r.m.prevInterval },
];

/** The by-segment sheet, in the order the lab's own figure uses. */
const PM_SEG_ORDER = ['amplitude', 'riseTime', 'riseRate', 'fallRate', 'decayTime', 'duration'];

/*
 * Columns to lay the peak-metrics sheet out in, 0 for the screen default.
 *
 * Set only while the figure is being recorded for a PDF. The screen is wide
 * and takes three across comfortably; an A4 page is not, and three columns
 * squeezed onto it leave each panel's two groups stranded at opposite ends of
 * a stretched x axis. Two columns on a portrait page give each panel roughly
 * the proportions it has on screen.
 */
let pmExportCols = 0;

let pmState = {
  A: { classes: null, segs: null, side: 'both' },
  B: { classes: null, segs: null, side: 'both' },
  unit: 'pooled',
  /*
   * Per-metric y-axis limits, keyed by metric. Empty means auto.
   *
   * Per metric rather than one pair of numbers for the sheet, because the six
   * panels are in different units — an amplitude in fluorescence units and a
   * duration in seconds share no scale, and a single range would be
   * meaningless on five of the six. Each is stored independently so fixing the
   * amplitude axis to compare two exports does not disturb the rest.
   */
  yr: {},
  view: 'groups',
};

/** Every measured peak across every loaded recording, tagged and named. */
function pmPeaks() {
  const a = evResult;
  if (!a) return [];
  const recs = (a.all ? a.all.filter((r) => !r.error) : [a]).filter((r) => r.peakTags);
  const out = [];
  recs.forEach((r, i) => {
    for (const p of r.peakTags) {
      if (!p.m) continue;
      out.push({ ...p, rec: r.name || `recording ${i + 1}`, recIdx: i });
    }
  });
  return out;
}

/** Segment names present across the loaded recordings, in body order. */
function pmSegments(peaks) {
  const seen = [...new Set(peaks.map((p) => p.seg))];
  return seen.sort((x, y) => segPosition(x) - segPosition(y));
}

function pmClasses(peaks) {
  const order = [...COMPOSITION_TYPES, 'singleton'];
  const seen = new Set(peaks.map((p) => p.cls));
  return order.filter((c) => seen.has(c)).concat([...seen].filter((c) => !order.includes(c)));
}

/** Does this peak belong in the group as currently defined? */
function pmMatch(p, g) {
  if (g.classes && !g.classes.has(p.cls)) return false;
  if (g.segs && !g.segs.has(p.seg)) return false;
  if (g.side !== 'both' && p.side !== g.side) return false;
  return true;
}

const pmMedian = (v) => {
  const a = v.filter(Number.isFinite).slice().sort((x, y) => x - y);
  if (!a.length) return NaN;
  const i = (a.length - 1) / 2;
  return a.length % 2 ? a[i] : (a[Math.floor(i)] + a[Math.ceil(i)]) / 2;
};
const pmQ = (v, p) => {
  const a = v.filter(Number.isFinite).slice().sort((x, y) => x - y);
  if (!a.length) return NaN;
  const pos = (p / 100) * (a.length - 1);
  const lo = Math.floor(pos), hi = Math.ceil(pos);
  return lo === hi ? a[lo] : a[lo] + (a[hi] - a[lo]) * (pos - lo);
};

/**
 * Mann-Whitney U, normal approximation with a tie correction.
 *
 * Reported for the POOLED comparison only, and labelled as what it is. Peaks
 * within one animal are not independent observations: a recording with ninety
 * peaks contributes ninety rows and dominates the test, so this p-value
 * answers "do these two piles of peaks differ", not "do these two kinds of
 * event differ in larvae". The per-recording summary beside it is the
 * comparison that generalises, and with eight recordings it is the one worth
 * reporting.
 */
function pmMannWhitney(x, y) {
  const a = x.filter(Number.isFinite), b = y.filter(Number.isFinite);
  const n1 = a.length, n2 = b.length;
  if (n1 < 3 || n2 < 3) return null;
  const all = a.map((v) => [v, 0]).concat(b.map((v) => [v, 1])).sort((p, q) => p[0] - q[0]);
  const rank = new Array(all.length);
  let tieSum = 0;
  for (let i = 0; i < all.length;) {
    let j = i;
    while (j + 1 < all.length && all[j + 1][0] === all[i][0]) j++;
    const r = (i + j) / 2 + 1;
    for (let k = i; k <= j; k++) rank[k] = r;
    const t = j - i + 1;
    if (t > 1) tieSum += t * t * t - t;
    i = j + 1;
  }
  let r1 = 0;
  for (let i = 0; i < all.length; i++) if (all[i][1] === 0) r1 += rank[i];
  const u1 = r1 - (n1 * (n1 + 1)) / 2;
  const u = Math.min(u1, n1 * n2 - u1);
  const mu = (n1 * n2) / 2;
  const N = n1 + n2;
  const sd = Math.sqrt((n1 * n2 / 12) * ((N + 1) - tieSum / (N * (N - 1))));
  if (!(sd > 0)) return null;
  const z = (Math.abs(u - mu) - 0.5) / sd;
  // Two-sided normal tail, Abramowitz & Stegun 7.1.26
  const t = 1 / (1 + 0.3275911 * (z / Math.SQRT2));
  const erf = 1 - (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t
    - 0.284496736) * t + 0.254829592) * t * Math.exp(-(z / Math.SQRT2) * (z / Math.SQRT2));
  return { u, z, p: Math.max(0, Math.min(1, 1 - erf)), n1, n2 };
}

/**
 * Wilcoxon signed-rank, for the per-recording comparison.
 *
 * The recordings are the SAME on both sides of this comparison — each
 * contributes a median to A and a median to B — so the pairing is real and
 * throwing it away for an unpaired test would discard most of the power. Each
 * animal is its own control.
 *
 * Exact by enumeration up to 15 pairs, normal approximation above. With eight
 * recordings the normal approximation is poor, and an exact test over 2^8 sign
 * assignments costs nothing; approximating here to save 256 iterations would
 * be a worse p-value for no reason. Note the floor: with n pairs the smallest
 * achievable two-sided p is 2/2^n, so eight recordings cannot go below 0.0078
 * however cleanly they separate.
 */
function pmWilcoxon(pairs) {
  const d = pairs.map(([a, b]) => a - b).filter((x) => Number.isFinite(x) && x !== 0);
  const n = d.length;
  if (n < 5) return null;                    // below this nothing can reach 0.05
  const abs = d.map((x, i) => [Math.abs(x), i]).sort((p1, p2) => p1[0] - p2[0]);
  const rank = new Array(n);
  let tieSum = 0;
  for (let i = 0; i < n;) {
    let j = i;
    while (j + 1 < n && abs[j + 1][0] === abs[i][0]) j++;
    const r = (i + j) / 2 + 1;
    for (let k = i; k <= j; k++) rank[abs[k][1]] = r;
    const t = j - i + 1;
    if (t > 1) tieSum += t * t * t - t;
    i = j + 1;
  }
  let wPlus = 0;
  for (let i = 0; i < n; i++) if (d[i] > 0) wPlus += rank[i];
  const total = (n * (n + 1)) / 2;
  const stat = Math.min(wPlus, total - wPlus);

  if (n <= 15) {
    let atOrBelow = 0;
    const combos = 1 << n;
    for (let m = 0; m < combos; m++) {
      let w = 0;
      for (let i = 0; i < n; i++) if (m & (1 << i)) w += rank[i];
      if (Math.min(w, total - w) <= stat) atOrBelow++;
    }
    return { w: stat, n, p: Math.min(1, atOrBelow / combos), exact: true };
  }
  const mu = total / 2;
  const sd = Math.sqrt((n * (n + 1) * (2 * n + 1)) / 24 - tieSum / 48);
  if (!(sd > 0)) return null;
  const z = (Math.abs(wPlus - mu) - 0.5) / sd;
  const t = 1 / (1 + 0.3275911 * (z / Math.SQRT2));
  const erf = 1 - (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t
    - 0.284496736) * t + 0.254829592) * t * Math.exp(-(z / Math.SQRT2) * (z / Math.SQRT2));
  return { w: stat, n, p: Math.max(0, Math.min(1, 1 - erf)), exact: false };
}

/** Tie-averaged ranks, for Spearman. */
function pmRanks(v) {
  const idx = v.map((x, i) => [x, i]).sort((a, b) => a[0] - b[0]);
  const r = new Array(v.length);
  for (let i = 0; i < idx.length;) {
    let j = i;
    while (j + 1 < idx.length && idx[j + 1][0] === idx[i][0]) j++;
    const avg = (i + j) / 2 + 1;
    for (let k = i; k <= j; k++) r[idx[k][1]] = avg;
    i = j + 1;
  }
  return r;
}

/**
 * Spearman's rho — Pearson on ranks, so monotone rather than linear.
 *
 * The question along the body is whether a metric rises or falls segment by
 * segment, not whether it does so in a straight line; a metric that climbs
 * steeply then levels off is still a gradient. Rank correlation says that and
 * a linear fit would understate it.
 */
function pmSpearman(xs, ys) {
  const n = xs.length;
  if (n < 3) return NaN;
  const rx = pmRanks(xs), ry = pmRanks(ys);
  const mx = rx.reduce((a, b) => a + b, 0) / n;
  const my = ry.reduce((a, b) => a + b, 0) / n;
  let sxy = 0, sxx = 0, syy = 0;
  for (let i = 0; i < n; i++) {
    const dx = rx[i] - mx, dy = ry[i] - my;
    sxy += dx * dy; sxx += dx * dx; syy += dy * dy;
  }
  return (sxx > 0 && syy > 0) ? sxy / Math.sqrt(sxx * syy) : NaN;
}

/**
 * The tab's own tables, redrawn onto a canvas so the PDF can carry them.
 *
 * Read back out of the DOM rather than rebuilt from the data. The tables on
 * screen are already the product of every filter, exclusion and unit choice in
 * play; regenerating them for the export would be a second implementation of
 * all of that, free to disagree with the first. Reading the rendered table
 * guarantees the sheet and the screen say the same thing.
 */
function pmDrawTables() {
  const cv = $('cv-pm-tables');
  if (!cv) return;
  const tables = [];
  for (const el of document.querySelectorAll('#peakmet-host table')) {
    const cap = el.querySelector('caption');
    const trs = [...el.querySelectorAll('tr')];
    if (!trs.length) continue;
    const cells = (tr) => [...tr.children].map((c) => c.textContent.replace(/\s+/g, ' ').trim());
    const headRow = trs.find((tr) => tr.querySelector('th'));
    const headers = headRow ? cells(headRow) : [];
    const rows = trs.filter((tr) => tr !== headRow && tr.querySelector('td')).map(cells);
    if (!rows.length) continue;
    // Right-align whatever reads as a number, which is how the table on screen
    // is already aligned.
    const nums = headers.map((_, c) => rows.every((r) => !r[c]
      || /^[−-]?[\d.,]+(\s*[–-]\s*[−-]?[\d.,]+)?%?\*?$/.test(r[c])
      || /^&?lt;?0?\.\d+/.test(r[c]) || r[c] === '—'))
      .map((ok, c) => (ok ? c : -1)).filter((c) => c >= 0);
    tables.push({ caption: cap ? cap.textContent.replace(/\s+/g, ' ').trim() : '',
      headers, rows, nums });
  }
  try {
    drawTables(cv, { tables, title: 'Peak metrics — tables as shown on the tab' });
  } catch (e) { console.error('tables failed to render', e); }
}

/**
 * A peak's value for one metric if it COUNTS in that metric's statistics,
 * else null. The one rule every table, plot, test and the inspector's
 * "counted" mark use, so the mark cannot say a peak counts where the
 * numbers leave it out: a truncated peak has no honest duration, decay or
 * fall rate, and a missing value (no onset found, no neighbouring peak) is
 * missing rather than zero.
 */
function pmCounts(p, met) {
  if (met.needsWhole && p.m.truncated) return null;
  const v = met.from(p);
  return Number.isFinite(v) ? v : null;
}

/** Why a peak does not count in a metric, for the inspector's readout. */
function pmWhyNot(p, met) {
  if (met.needsWhole && p.m.truncated) return 'truncated';
  if (met.key === 'prevInterval') return 'first peak in trace';
  if (met.key === 'nextInterval') return 'last peak in trace';
  if (p.m.riseTime === null && /^rise/.test(met.key)) return 'no onset found';
  return 'not measured';
}

/** Values for one metric in one group, with truncated peaks handled. */
function pmValues(peaks, g, met) {
  const out = [];
  for (const p of peaks) {
    if (!pmMatch(p, g)) continue;
    const v = pmCounts(p, met);
    if (v !== null) out.push(v);
  }
  return out;
}

/** One value per recording — the unit that generalises to animals. */
function pmPerRecording(peaks, g, met) {
  const by = new Map();
  for (const p of peaks) {
    if (!pmMatch(p, g)) continue;
    const v = pmCounts(p, met);
    if (v === null) continue;
    if (!by.has(p.rec)) by.set(p.rec, []);
    by.get(p.rec).push(v);
  }
  return [...by.entries()].map(([rec, v]) => ({ rec, v: pmMedian(v), n: v.length }));
}

/**
 * Per-recording medians for A and B, aligned by recording.
 *
 * Only recordings that contributed peaks to BOTH groups can be paired. A
 * recording present in one and absent from the other is kept in its own
 * group's distribution but takes no part in the paired test, since there is
 * nothing to pair it with.
 */
function pmPairs(peaks, met) {
  const A = new Map(pmPerRecording(peaks, pmState.A, met).map((x) => [x.rec, x.v]));
  const B = new Map(pmPerRecording(peaks, pmState.B, met).map((x) => [x.rec, x.v]));
  const recs = [...new Set([...A.keys(), ...B.keys()])].sort();
  return recs.map((r) => [A.has(r) ? A.get(r) : NaN, B.has(r) ? B.get(r) : NaN]);
}

/** Whether any axis is pinned, for the collapsed summary line. */
function pmRangeNote() {
  const fixed = PM_METRICS.filter((m) => {
    const r = pmState.yr[m.key];
    return r && (Number.isFinite(r.min) || Number.isFinite(r.max));
  });
  if (!fixed.length) return '(auto)';
  return `<span style="color:var(--warn)">&mdash; ${fixed.length} `
    + `${fixed.length === 1 ? 'axis' : 'axes'} fixed</span>`;
}

function pmChips(id, items, chosen, colourFor) {
  return items.map((t) => `<label class="check" style="margin:0;white-space:nowrap">
    <input type="checkbox" class="${id}" data-v="${t}"${chosen.has(t) ? ' checked' : ''}>
    <span style="color:var(--text-secondary)">${colourFor ? colourFor(t) : ''}${t}</span>
  </label>`).join('');
}

/**
 * One panel's worth of by-segment data.
 *
 * Every peak in the segment counts, whatever component it belongs to: the
 * question this sheet answers is how a property varies along the body, and
 * filtering to one class would answer a different one. Side follows the group
 * A selector, since that is the only side control on the tab.
 */
function pmSegmentPanel(peaks, met, segs, recNames, units) {
  const side = pmState.A.side;
  const perRec = recNames.map((rec) => segs.map((sg) => {
    const vals = [];
    for (const p of peaks) {
      if (p.rec !== rec || p.seg !== sg) continue;
      if (side !== 'both' && p.side !== side) continue;
      const v = pmCounts(p, met);
      if (v !== null) vals.push(v);
    }
    return vals.length ? pmMedian(vals) : NaN;
  }));
  // Median of the per-recording medians: the recording is the unit here as it
  // is everywhere else on this tab, so one busy preparation cannot carry a
  // segment on its own.
  const group = segs.map((_, si) => {
    const col = perRec.map((r) => r[si]).filter(Number.isFinite);
    return col.length ? pmMedian(col) : NaN;
  });
  const yr = pmState.yr[met.key] || {};
  /*
   * The axis carries the signal's real units, not a bare "/s". A rate panel
   * labelled only "/s" says nothing about what is changing, and this sheet is
   * meant to go into a figure where the axis has to stand alone.
   */
  const axis = met.unit === '/s' ? `${units} / s`
    : met.unit === 's' ? 's' : units;
  return { label: pmLabel(met), unit: axis, perRec, group,
    yMin: yr.min, yMax: yr.max, nonNegative: met.key !== 'amplitude' && met.key !== 'value' };
}

/**
 * Thoracic against abdominal, one pair per recording.
 *
 * This is the comparison the dashed divider in the figure already asserts, so
 * it is the one worth testing. Each recording contributes a thoracic value and
 * an abdominal value and the two are compared within the animal, which removes
 * every between-preparation difference — expression level, focus, laser power
 * — from the comparison. A recording with peaks on only one side of the
 * divider cannot be paired and takes no part.
 *
 * The per-region value is the median of that recording's SEGMENT medians, not
 * the median of its peaks. That is deliberate: pooling peaks would let one
 * busy segment speak for a whole region, and it would also mean the number in
 * this table did not match the large mark in the panel above it.
 */
function pmThoraxAbdomen(peaks, met, segs, recNames) {
  const { perRec } = pmSegmentPanel(peaks, met, segs, recNames, '');
  const isT = segs.map((sg) => String(sg).startsWith('t'));
  const pairs = [];
  for (const row of perRec) {
    const th = row.filter((v, i) => isT[i] && Number.isFinite(v));
    const ab = row.filter((v, i) => !isT[i] && Number.isFinite(v));
    if (!th.length || !ab.length) continue;
    pairs.push([pmMedian(th), pmMedian(ab)]);
  }
  return {
    pairs,
    thorax: pmMedian(pairs.map((x) => x[0])),
    abdomen: pmMedian(pairs.map((x) => x[1])),
    test: pmWilcoxon(pairs),
  };
}

/**
 * A trend along the body, as a correlation per recording.
 *
 * The alternative — a test between every pair of segments — would be 28
 * comparisons per metric on eight recordings, and the gradients here are
 * monotonic rather than one segment standing out. A trend test asks the
 * question actually being asked and is far more powerful: it uses the ORDER of
 * the segments, which a pairwise sweep throws away and then pays for in
 * multiple-comparison correction.
 *
 * Spearman's rho is computed WITHIN each recording, between segment position
 * and that recording's per-segment median, and the resulting rho values are
 * then tested against zero. Correlating the pooled medians instead would give
 * one rho with no error estimate and no way to say whether the gradient is
 * consistent across animals, which is the claim a figure like this makes.
 * A recording needs at least three segments with values to have a rho at all.
 */
function pmTrend(peaks, met, segs, recNames) {
  const { perRec } = pmSegmentPanel(peaks, met, segs, recNames, '');
  const pos = segs.map((sg) => segPosition(sg));
  const rhos = [];
  for (const row of perRec) {
    const xs = [], ys = [];
    row.forEach((v, i) => { if (Number.isFinite(v)) { xs.push(pos[i]); ys.push(v); } });
    if (xs.length < 3) continue;
    const r = pmSpearman(xs, ys);
    if (Number.isFinite(r)) rhos.push(r);
  }
  return { rhos, median: pmMedian(rhos), test: pmWilcoxon(rhos.map((r) => [r, 0])) };
}

/**
 * The two tests that belong with the by-segment figure, and what they mean.
 *
 * Only two, and not a segment-by-segment sweep: see `pmTrend` for why. Both
 * are paired and both take the recording as the unit, so neither is inflated
 * by the number of peaks a preparation happened to produce.
 */
function pmSegmentTests(peaks, segs, metrics, recNames) {
  const nT = segs.filter((sg) => String(sg).startsWith('t')).length;
  const nA = segs.length - nT;
  const f = (v, d = 3) => (Number.isFinite(v) ? v.toFixed(d) : '\u2014');
  const pcell = (t) => (t
    ? `${t.p < 0.001 ? '&lt;0.001' : f(t.p)}${t.exact
      ? '<span style="color:var(--text-muted)" title="exact">*</span>' : ''}`
    : '\u2014');

  const ta = (nT && nA) ? metrics.map((m) => ({ m, r: pmThoraxAbdomen(peaks, m, segs, recNames) })) : null;
  const tr = metrics.map((m) => ({ m, r: pmTrend(peaks, m, segs, recNames) }));
  // The exact signed-rank floor, which is the honest ceiling on significance
  // here: with n pairs no two-sided p can fall below 2/2^n.
  const nMax = Math.max(0, ...tr.map((x) => (x.r.test ? x.r.test.n : 0)),
    ...(ta ? ta.map((x) => (x.r.test ? x.r.test.n : 0)) : [0]));
  const floor = nMax >= 5 ? 2 / Math.pow(2, nMax) : NaN;

  /*
   * Why a p can be blank. Below five pairs the signed-rank test cannot reach
   * 0.05 at all — 2/2^4 is 0.125 — so `pmWilcoxon` declines rather than
   * returning a number that could never be significant. Said plainly here,
   * because a column of dashes otherwise reads as a bug.
   */
  const anyTest = tr.some((x) => x.r.test) || (ta && ta.some((x) => x.r.test));
  const tooFew = anyTest ? '' : `<div class="callout warn"><b>No p-values: too
    few recordings.</b> The signed-rank test needs at least <b>5</b> paired
    recordings and this sheet has <b>${recNames.length}</b>. It is not that the
    effect is weak &mdash; with four pairs the smallest two-sided p the test can
    produce is 0.125, so no arrangement of the data could reach 0.05 and
    reporting a number would be misleading. The medians and the <b>change</b>
    column are still the right description; load more recordings to test
    them.</div>`;

  const taBlock = ta ? `<table class="metrics" style="margin-top:18px">
    <caption>Thorax vs abdomen &mdash; Wilcoxon signed-rank, paired within recording</caption>
    <tr><th>metric</th><th style="text-align:right">thorax</th>
      <th style="text-align:right">abdomen</th>
      <th style="text-align:right">change</th>
      <th style="text-align:right">pairs</th><th style="text-align:right">p</th></tr>
    ${ta.map(({ m, r }) => {
    const d = (Number.isFinite(r.thorax) && Number.isFinite(r.abdomen) && r.thorax !== 0)
      ? ((r.abdomen - r.thorax) / Math.abs(r.thorax)) * 100 : NaN;
    return `<tr><td>${pmLabel(m)}</td>
        <td class="num">${f(r.thorax)}</td>
        <td class="num">${f(r.abdomen)}</td>
        <td class="num">${Number.isFinite(d)
    ? `${d > 0 ? '+' : ''}${d.toFixed(0)}%` : '\u2014'}</td>
        <td class="num">${r.pairs.length}</td>
        <td class="num">${pcell(r.test)}</td></tr>`;
  }).join('')}
  </table>
  <div class="callout"><b>What this test does.</b> For each recording it takes
    the median of that recording's thoracic segment medians and the median of
    its abdominal ones, then compares the two <i>within</i> the animal. Pairing
    is the point: expression level, focus and laser power differ between
    preparations and would swamp a segment effect if the values were pooled and
    compared as two independent heaps. <b>pairs</b> is the number of recordings
    that had peaks on both sides of the divider &mdash; one that contributed
    only thoracic or only abdominal peaks has nothing to pair and is left out.
    <b>change</b> is the abdominal median relative to the thoracic one, shown
    because a p-value says nothing about size.</div>` : `<div class="callout warn">
    <b>No thorax/abdomen test.</b> The segments on the figure are
    ${nT ? 'all thoracic' : 'all abdominal'}, so there is nothing to compare
    across the divider. The trend test below still applies.</div>`;

  return `${tooFew}${taBlock}
  <table class="metrics" style="margin-top:18px">
    <caption>Gradient along the body &mdash; Spearman &rho; per recording, tested against zero</caption>
    <tr><th>metric</th><th style="text-align:right">median &rho;</th>
      <th style="text-align:right">direction</th>
      <th style="text-align:right">recordings</th><th style="text-align:right">p</th></tr>
    ${tr.map(({ m, r }) => `<tr><td>${pmLabel(m)}</td>
      <td class="num">${f(r.median, 2)}</td>
      <td class="num" style="color:var(--text-secondary)">${!Number.isFinite(r.median)
    ? '\u2014'
    /*
     * A rho of 0.01 is not a shallow gradient, it is no gradient, and naming a
     * direction for it would put a claim in the table that the number does not
     * support. Amplitude here is the case in point: it climbs from T2 to A1 and
     * falls away to A6, which is a real pattern and not a monotone one.
     */
    : Math.abs(r.median) < 0.1 ? 'negligible (\u03c1 \u2248 0)'
      : (r.median > 0 ? 'rises posteriorly' : 'falls posteriorly')}</td>
      <td class="num">${r.rhos.length}</td>
      <td class="num">${pcell(r.test)}</td></tr>`).join('')}
  </table>
  <div class="callout"><b>What this test does.</b> Within each recording it
    correlates segment position against that recording's per-segment median,
    giving one &rho; per animal: &minus;1 is a perfectly falling gradient, +1 a
    perfectly rising one, 0 no order at all. Those &rho; values are then tested
    against zero, so the question is whether the gradient points the same way
    in animal after animal rather than whether one pooled curve happens to
    slope. A rank correlation is used because the gradients are monotone but
    not straight &mdash; a metric that climbs steeply then levels off is still
    a gradient, and a linear fit would call it a weak one. <b>direction</b>
    reads <b>negligible</b> when the median &rho; is within 0.1 of zero: a
    small p beside a negligible &rho; means the sign was the same in every
    recording but the ordering is far too weak to call a gradient, which is a
    reproducible nothing rather than a result.
    <b>recordings</b> counts those with at least three segments measured, the
    minimum for a correlation to exist.</div>
  <div class="callout"><b>Why only these two, and how far they can go.</b>
    Testing every pair of segments would be
    ${(segs.length * (segs.length - 1)) / 2} comparisons per metric and
    ${metrics.length * ((segs.length * (segs.length - 1)) / 2)} in this sheet;
    after correction almost nothing would survive, and the ordered question
    &mdash; does the metric change along the body &mdash; would still not have
    been asked. The two tests here ask it directly and cost one p-value each.
    ${Number.isFinite(floor) ? `Note the ceiling: an exact signed-rank test on
    ${nMax} recordings cannot produce a two-sided p below
    <b>${floor.toFixed(4)}</b> however cleanly the values separate, because
    there are only 2<sup>${nMax}</sup> ways the signs can fall. A p at that
    value means every recording agreed, which is the strongest statement this
    many animals can make.` : ''}
    Both tests use the recording as the unit of analysis, so neither is
    inflated by a preparation that happened to fire more often; peaks within
    one animal are not independent observations, and treating them as such is
    what makes an <i>n</i> of several hundred peaks look convincing when it is
    really an <i>n</i> of ${recNames.length}.
    ${'' /* asterisk legend */}<span style="color:var(--text-muted)">
    * marks an exact p rather than a normal approximation.</span></div>`;
}

/**
 * The table that belongs under the by-segment figure.
 *
 * Rows are segments and columns are metrics, so the table says in numbers
 * exactly what the panels say in dots. The A-vs-B tables are hidden in this
 * view: they describe a different comparison entirely, and leaving them under
 * an all-classes by-segment figure invited reading one as the other.
 */
function pmSegmentTable(peaks, segs) {
  const recNames = [...new Set(peaks.map((p) => p.rec))];
  const metrics = PM_SEG_ORDER.map((k) => PM_METRICS.find((m) => m.key === k)).filter(Boolean);
  const cells = metrics.map((m) => pmSegmentPanel(peaks, m, segs, recNames, ''));
  const f = (v) => (Number.isFinite(v) ? v.toFixed(3) : '\u2014');
  return `<table class="metrics" style="margin-top:18px">
    <caption>Group median by segment &mdash; median of the per-recording medians</caption>
    <tr><th>segment</th><th style="text-align:right">recordings</th>
      ${metrics.map((m) => `<th style="text-align:right;font-weight:400;font-size:11px">${pmLabel(m)}</th>`).join('')}</tr>
    ${segs.map((sg, si) => {
    // How many recordings actually contributed to this segment, which is the
    // n every statistic below would be computed on.
    const nRec = cells[0].perRec.filter((r) => Number.isFinite(r[si])).length;
    return `<tr><td><b>${String(sg).toUpperCase()}</b></td>
        <td class="num">${nRec}</td>
        ${cells.map((c) => `<td class="num">${f(c.group[si])}</td>`).join('')}</tr>`;
  }).join('')}
  </table>
  <div class="hint">Each cell is the median across recordings of that
    recording's own median for that segment, matching the large marks above.
    <b>recordings</b> is how many contributed a value at all &mdash; a segment
    with fewer is not a weaker effect, it is a smaller sample, and it is the
    <i>n</i> any test on that segment would use.</div>
  ${pmSegmentTests(peaks, segs, metrics, recNames)}`;
}

// ---------------------------------------------------------- peak inspector
/*
 * One trace at a time, close up, with every measurement drawn on it.
 *
 * The trace is NOT re-derived here. The inspector calls the detector the
 * analysis called, on the same row, with the same parameters, and draws the
 * trace that call measured (`prepared`) and the metrics it returned. A second
 * copy of the smoothing and drift removal would be free to disagree with the
 * first, and an inspector that can disagree with what it inspects is worse
 * than none.
 */
const pmi = {
  rec: null,        // index into evRecs
  seg: null,        // lower-case segment name
  side: 'L',        // 'L' | 'R' | 'both'
  sel: null,        // { ti, k }: trace index and peak index
  win: null,        // [t0, t1] or null for the whole recording
  showVals: true,   // the selected peak's values drawn on the plot
  cache: new Map(), forResult: null,
};
const PMI_STEP_SPAN = 30;   // seconds shown when stepping from the whole view

const PMIW = timeWindow((p) => { pmi.win = p; pmiDraw(); });

/** The recordings that can be inspected, each with the peaks it was classified into. */
function pmiRecs() {
  const a = evResult;
  if (!a) return [];
  const list = a.all
    // a.all is built from evRecs in order, so the index is the same in both.
    ? a.all.map((r, i) => ({ i, name: r.name, tags: r.peakTags, src: evRecs[i] }))
    : [{ i: evRecIdx, name: a.label, tags: a.peakTags, src: evRecs[evRecIdx] }];
  return list.filter((r) => r.tags && r.src && !r.src.error);
}

/** The recording as the analysis read it: the selected cell, current import settings. */
function pmiInput(src) {
  if (src.cells && src.cells.length > 1 && src.text) {
    try {
      return parseCSV(src.text, { ...evImportOpts(), preferCell: $('ev-cell').value });
    } catch (e) { /* fall back to the stored parse, as runEvents does */ }
  }
  return src;
}

/** The selected trace(s), each with the trace it was measured on and its peaks. */
function pmiTraces() {
  const a = evResult;
  if (pmi.forResult !== a) { pmi.cache = new Map(); pmi.forResult = a; }
  const rec = pmiRecs().find((r) => r.i === pmi.rec);
  if (!rec) return null;
  const key = `${rec.i}|${pmi.seg}|${pmi.side}`;
  if (pmi.cache.has(key)) return pmi.cache.get(key);
  const inp = pmiInput(rec.src);
  const si = inp.segNames.findIndex((s) => String(s).toLowerCase() === pmi.seg);
  if (si < 0) return null;
  const p = { ...DEFAULT_PARAMS, ...(a.params || {}) };
  // Class by the node the peak became: same segment, side and frame.
  const clsOf = new Map(rec.tags.map((g) =>
    [`${String(g.seg).toLowerCase()}|${g.side}|${g.frame}`, g.cls]));
  const traces = [];
  for (const sd of (pmi.side === 'both' ? ['L', 'R'] : [pmi.side])) {
    const x = sd === 'L' ? inp.M[si] : (inp.Mright && inp.Mright[si]);
    if (!x) continue;
    const bs = prominenceBursts(x, inp.t, p);
    // The analysis skips a row whose range is under minRange; so does this.
    const silent = normaliseTrace(x).range < p.minRange;
    const peaks = silent ? [] : bs.filter((b) => b.metrics).map((b) => ({
      m: b.metrics,
      cls: clsOf.get(`${pmi.seg}|${sd.toLowerCase()}|${b.peakIndex}`) || 'singleton',
    }));
    traces.push({
      side: sd, label: sd === 'L' ? 'left' : 'right',
      colVar: sd === 'L' ? '--trace-l' : '--trace-r',
      raw: x, y: bs.prepared || null, peaks, silent,
    });
  }
  const order = [];
  traces.forEach((tr, ti) => tr.peaks.forEach((pk, k) => order.push({ ti, k, t: pk.m.peakT })));
  order.sort((u, v) => u.t - v.t);
  const out = { t: inp.t, traces, order, recName: rec.name };
  pmi.cache.set(key, out);
  return out;
}

function pmiHTML() {
  const recs = pmiRecs();
  if (!recs.length) return '';
  if (!recs.some((r) => r.i === pmi.rec)) {
    const cur = recs.find((r) => r.i === evRecIdx);
    pmi.rec = (cur || recs[0]).i; pmi.sel = null; pmi.win = null;
  }
  const rec = recs.find((r) => r.i === pmi.rec);
  const segs = rec.src.segNames.map((s) => String(s).toLowerCase());
  if (!segs.includes(pmi.seg)) { pmi.seg = segs.includes('t2') ? 't2' : segs[0]; pmi.sel = null; }
  const hasR = !!rec.src.Mright;
  if (!hasR) pmi.side = 'L';
  const opt = (v, label, on) => `<option value="${v}"${on ? ' selected' : ''}>${label}</option>`;
  return `<div class="card" style="margin-bottom:16px">
    <h2>Peak inspector</h2>
    <p class="hint">One trace close up, with what was measured drawn on it. The
      solid line is the trace the metrics come from &mdash; smoothed, and
      drift-removed when that is on &mdash; so the onset and offset are
      crossings of that line, not of the faint one behind it. Click a peak, or
      step with &#9664;/&#9654; or the arrow keys. Drag across the plot to
      zoom, Ctrl&nbsp;+&nbsp;wheel to zoom at the cursor, Shift&nbsp;+&nbsp;drag
      to pan, double-click for the whole recording; click the strip below to
      jump there.</p>
    <div class="toolbar" style="font-size:12px">
      <label${recs.length > 1 ? '' : ' style="display:none"'}>recording
        <select id="pmi-rec">${recs.map((r) => opt(r.i, r.name, r.i === pmi.rec)).join('')}</select></label>
      <label>segment <select id="pmi-seg">${segs.map((s) =>
    opt(s, s.toUpperCase(), s === pmi.seg)).join('')}</select></label>
      <label title="One side at a time keeps the marks readable; both overlays
left and right on one scale.">side <select id="pmi-side"${hasR ? '' : ' disabled'}>
        ${opt('L', 'left', pmi.side === 'L')}${opt('R', 'right', pmi.side === 'R')}
        ${opt('both', 'both', pmi.side === 'both')}</select></label>
      <span style="width:8px"></span>
      <button class="icon-btn" id="pmi-prev" title="Previous peak (left arrow)">&#9664; peak</button>
      <span id="pmi-pos" style="color:var(--text-muted);min-width:96px;text-align:center"></span>
      <button class="icon-btn" id="pmi-next" title="Next peak (right arrow)">peak &#9654;</button>
      <span style="width:8px"></span>
      <button class="icon-btn" id="pmi-zin" title="Zoom in (+)">+</button>
      <button class="icon-btn" id="pmi-zout" title="Zoom out (&minus;)">&minus;</button>
      <button class="icon-btn" id="pmi-all" title="Whole recording">whole</button>
      <label title="Draw the selected peak's values beside it on the plot, so
they are in the PNG and PDF too. Untick for a figure without them."><input
        type="checkbox" id="pmi-vals"${pmi.showVals ? ' checked' : ''}> values on plot</label>
      <span style="flex:1"></span>
      <button class="icon-btn" id="pmi-png">PNG</button>
      <button class="icon-btn" id="pmi-pdf">PDF</button>
    </div>
    <div class="plotwrap"><canvas class="plot" id="cv-pmi" tabindex="0"
      style="outline:none"></canvas></div>
    <div id="pmi-readout" style="margin-top:8px"></div>
  </div>`;
}

/** Move the selection by `dir` peaks, bringing it into view. */
function pmiStep(dir) {
  const D = pmiTraces();
  if (!D || !D.order.length) return;
  let i = pmi.sel ? D.order.findIndex((o) => o.ti === pmi.sel.ti && o.k === pmi.sel.k) : -1;
  if (i < 0) {
    // Nothing selected yet: start from the view, not from the recording's start.
    const from = pmi.win ? pmi.win[0] : -Infinity;
    i = D.order.findIndex((o) => o.t >= from);
    if (i < 0) i = 0;
    if (dir < 0 && i > 0) i -= 1;
  } else {
    i = Math.max(0, Math.min(D.order.length - 1, i + dir));
  }
  const o = D.order[i];
  pmi.sel = { ti: o.ti, k: o.k };
  const m = D.traces[o.ti].peaks[o.k].m;
  // The window most recently ASKED for, which may not be drawn yet: steps
  // faster than the screen redraws would otherwise each start from a stale view.
  const full = D.t[D.t.length - 1] - D.t[0];
  const zoomed = PMIW.t1 - PMIW.t0 < full - 1e-9;
  const a = PMIW.t0, b = PMIW.t1;
  const span = zoomed ? b - a : Math.min(PMI_STEP_SPAN, full);
  // Recentre only when the peak's extent is not already comfortably in view,
  // so stepping through a dense stretch does not shift it every keypress.
  const margin = span * 0.1;
  if (!zoomed || m.onT < a + margin || m.offT > b - margin) {
    PMIW.set(m.peakT - span / 2, m.peakT + span / 2);
  } else {
    pmiDraw();
  }
}

function pmiReadout(D) {
  const host = $('pmi-readout');
  if (!host) return;
  const pos = $('pmi-pos');
  const silentNote = D.traces.filter((tr) => tr.silent)
    .map((tr) => `${tr.label} is below the minimum range and was not analysed`);
  if (!pmi.sel || !D.traces[pmi.sel.ti] || !D.traces[pmi.sel.ti].peaks[pmi.sel.k]) {
    if (pos) pos.textContent = `${D.order.length} peak${D.order.length === 1 ? '' : 's'}`;
    host.innerHTML = `<div class="hint">${silentNote.length ? `${silentNote.join('; ')}. ` : ''}
      Select a peak to see its measurements.</div>`;
    return;
  }
  const tr = D.traces[pmi.sel.ti];
  const pk = tr.peaks[pmi.sel.k];
  const m = pk.m;
  const i = D.order.findIndex((o) => o.ti === pmi.sel.ti && o.k === pmi.sel.k);
  if (pos) pos.textContent = `peak ${i + 1} of ${D.order.length}`;
  const f = (v, d = 3) => (Number.isFinite(v) ? v.toFixed(d) : '—');
  const cell = (label, value, title = '') => `<div${title ? ` title="${title}"` : ''}
      style="border:1px solid var(--border);border-radius:6px;padding:5px 9px;min-width:112px">
      <div style="font-size:10.5px;color:var(--text-muted)">${label}</div>
      <div style="font:12.5px var(--mono)">${value}</div></div>`;
  const sw = COMPOSITION_COLOUR[pk.cls] ? swatch(pk.cls) : '';
  const counts = PM_METRICS.filter((met) => pmCounts(pk, met) !== null);
  const missing = PM_METRICS.filter((met) => pmCounts(pk, met) === null);
  host.innerHTML = `<div style="display:flex;flex-wrap:wrap;gap:6px">
    ${cell('time (s)', f(m.peakT, 2))}
    ${cell('side', tr.label)}
    ${cell('class', `${sw}${pk.cls}`)}
    ${cell('baseline', `${f(m.baseline)} ${m.baselineLocal ? 'local' : 'global'}`)}
    ${PM_METRICS.map((met) => cell(pmLabel(met), f(met.from({ m })))).join('')}
    ${cell('truncated', m.truncated ? 'yes' : 'no', m.truncated
    ? 'The next event arrived before this one came back down, so its duration, decay and fall rate are not measured.'
    : '')}
  </div>
  <div style="margin-top:8px;font-size:12px;line-height:1.6">
    <b>Counted in:</b> ${counts.length ? counts.map((met) => pmLabel(met)).join(' · ') : 'none'}<br>
    <b>Not counted in:</b> ${missing.length
    ? missing.map((met) => `${pmLabel(met)} <span style="color:var(--text-muted)">(${pmWhyNot(pk, met)})</span>`).join(' · ')
    : '<span style="color:var(--text-muted)">nothing — every metric uses this peak</span>'}
  </div>${silentNote.length ? `<div class="hint">${silentNote.join('; ')}.</div>` : ''}`;
}

/*
 * 'full' when the peak counts in every measurement, 'partial' when some leave
 * it out. The intervals are not part of this: a first or last peak has no
 * neighbour on one side, which says nothing about how well it was measured.
 */
const PMI_MEASURES = PM_METRICS.filter((met) => !/Interval$/.test(met.key));
function pmiCounted(pk) {
  return PMI_MEASURES.every((met) => pmCounts(pk, met) !== null) ? 'full' : 'partial';
}

/** The selected peak's values, for the box drawn beside it. */
function pmiSelInfo(D) {
  if (!pmi.sel) return null;
  const tr = D.traces[pmi.sel.ti];
  const pk = tr && tr.peaks[pmi.sel.k];
  if (!pk) return null;
  const f = (v) => {
    if (!Number.isFinite(v)) return '—';
    const a = Math.abs(v);
    return a >= 100 ? v.toFixed(1) : a >= 10 ? v.toFixed(2) : v.toFixed(3);
  };
  const rows = PM_METRICS.map((met) => {
    const v = pmCounts(pk, met);
    const label = met.unit === '' ? `${met.label} (${pmSignalUnit()})` : met.label;
    return { label, value: f(v), counted: v !== null, why: v === null ? pmWhyNot(pk, met) : '' };
  });
  return {
    head: `${pk.cls} · ${tr.label} · ${f(pk.m.peakT)} s${pk.m.truncated ? ' · truncated' : ''}`,
    rows,
  };
}

function pmiDraw() {
  const cv = $('cv-pmi');
  if (!cv) return;
  const D = pmiTraces();
  if (!D) return;
  const muted = cssVar('--text-muted') || '#888';
  const traces = D.traces.map((tr) => ({
    ...tr,
    col: cssVar(tr.colVar) || (tr.side === 'L' ? '#cc3311' : '#0077bb'),
    peaks: tr.peaks.map((pk) => ({
      ...pk, col: (COMPOSITION_COLOUR[pk.cls] && cssVar(COMPOSITION_COLOUR[pk.cls])) || muted,
      counted: pmiCounted(pk),
    })),
  }));
  const lo0 = D.t[0], hi0 = D.t[D.t.length - 1];
  // A window carried over from a longer recording may not fit this one.
  if (pmi.win && (pmi.win[1] <= lo0 || pmi.win[0] >= hi0)) pmi.win = null;
  const win = pmi.win
    ? [Math.max(lo0, pmi.win[0]), Math.min(hi0, pmi.win[1])] : null;
  const a = evResult;
  const sideText = pmi.side === 'both' ? 'both sides' : `${pmi.side === 'L' ? 'left' : 'right'} side`;
  const geo = drawPeakInspector(cv, {
    t: D.t, traces, win, sel: pmi.sel,
    selInfo: pmi.showVals ? pmiSelInfo(D) : null,
    unit: pmSignalUnit(),
    rawLabel: a && a.dff ? 'ΔF/F₀ before smoothing' : 'trace before smoothing',
    title: `${D.recName} — ${String(pmi.seg).toUpperCase()}, ${sideText} · `
      + `${D.order.length} peak${D.order.length === 1 ? '' : 's'}`,
  });
  if (!geo) return;
  PMIW.sync(geo.t0, geo.t1, lo0, hi0);
  pmiReadout(D);
  /*
   * Wired once per canvas, reading the layout through `G` when an event
   * fires. This canvas is redrawn in place — stepping and zooming do not
   * rebuild it, so it keeps focus for the arrow keys — and attaching on every
   * draw would stack the handlers until one wheel turn zoomed five times.
   */
  const G = pmi.geo || (pmi.geo = {});
  Object.assign(G, geo);
  if (cv.dataset.wired) return;
  cv.dataset.wired = '1';
  attachPlotZoom(cv, G, PMIW, (x, y) => {
    let best = null, bd = 12 * 12;
    for (const h of G.hits) {
      const d = (h.x - x) ** 2 + (h.y - y) ** 2;
      if (d < bd) { bd = d; best = h; }
    }
    if (best) { pmi.sel = { ti: best.ti, k: best.k }; pmiDraw(); }
  });
  // The overview strip: click or drag to move the window there.
  cv.addEventListener('mousedown', (e) => {
    const r = cv.getBoundingClientRect();
    const y = e.clientY - r.top;
    if (e.button !== 0 || y < G.ovTop || y > G.ovBot) return;
    e.preventDefault();
    const { lo0: L0, hi0: H0 } = G;
    const span = pmi.win ? G.t1 - G.t0 : Math.min(PMI_STEP_SPAN, H0 - L0);
    const go = (cx) => {
      const c = L0 + ((cx - r.left - G.padL) / G.plotW) * (H0 - L0);
      PMIW.set(c - span / 2, c + span / 2);
    };
    go(e.clientX);
    const move = (ev) => go(ev.clientX);
    const up = () => {
      window.removeEventListener('mousemove', move);
      window.removeEventListener('mouseup', up);
    };
    window.addEventListener('mousemove', move);
    window.addEventListener('mouseup', up);
  });
}

function pmiWire() {
  if (!$('cv-pmi')) return;
  $('pmi-rec').addEventListener('change', (e) => {
    // A different recording has its own length, so the window starts over.
    pmi.rec = Number(e.target.value); pmi.sel = null; pmi.win = null;
    renderPeakMetrics();
  });
  // Segment and side keep the window: the same moment in a neighbouring
  // segment, or on the other side, is usually the next thing to look at.
  $('pmi-seg').addEventListener('change', (e) => { pmi.seg = e.target.value; pmi.sel = null; pmiDraw(); });
  $('pmi-side').addEventListener('change', (e) => { pmi.side = e.target.value; pmi.sel = null; pmiDraw(); });
  $('pmi-prev').addEventListener('click', () => pmiStep(-1));
  $('pmi-next').addEventListener('click', () => pmiStep(1));
  $('pmi-zin').addEventListener('click', () => PMIW.zoom(0.5));
  $('pmi-zout').addEventListener('click', () => PMIW.zoom(2));
  $('pmi-all').addEventListener('click', () => PMIW.whole());
  $('pmi-vals').addEventListener('change', (e) => { pmi.showVals = e.target.checked; pmiDraw(); });
  $('cv-pmi').addEventListener('keydown', (e) => {
    const act = { ArrowLeft: () => pmiStep(-1), ArrowRight: () => pmiStep(1),
      '+': () => PMIW.zoom(0.5), '=': () => PMIW.zoom(0.5), '-': () => PMIW.zoom(2) }[e.key];
    if (act) { e.preventDefault(); act(); }
  });
  $('pmi-png').addEventListener('click',
    () => exportFigure('png', { canvas: $('cv-pmi'), name: 'peak_inspector' }));
  $('pmi-pdf').addEventListener('click',
    () => exportFigure('pdf', { name: 'peak_inspector', sheets: [['cv-pmi']] }));
}

function renderPeakMetrics() {
  const host = $('peakmet-host');
  if (!host) return;
  // Local, like the other render functions': theirs carry different default
  // precisions and sharing one would quietly change every table on the page.
  const n = (v, d = 3) => (Number.isFinite(v) ? v.toFixed(d) : '\u2014');
  const a = evResult;
  const peaks = pmPeaks();

  if (!a) {
    host.innerHTML = `<div class="card"><h2>Peak metrics</h2>
      <p class="hint">Load recordings on the <b>Events</b> tab first. This tab
      measures the peaks that the event detection found, so it needs a
      detection run to measure.</p></div>`;
    return;
  }
  if (!peaks.length) {
    host.innerHTML = `<div class="card"><h2>Peak metrics</h2>
      <div class="callout warn"><b>No measured peaks.</b> Peak metrics are
      defined for the <b>prominence</b> detector, which is the calcium-imaging
      default. The threshold detector finds burst <i>intervals</i> rather than
      maxima, and an amplitude or a rise time measured from one would be an
      invented number rather than a measured one. Switch the detector on the
      Events tab, or load a calcium recording.</div></div>`;
    return;
  }

  const segs = pmSegments(peaks);
  const classes = pmClasses(peaks);
  if (!pmState.A.classes) {
    // The comparison this tab was built for, ready on arrival.
    const ant = classes.includes('Anterior burst') ? ['Anterior burst'] : classes.slice(0, 1);
    pmState.A.classes = new Set(ant);
    pmState.B.classes = new Set(classes.filter((c) => !ant.includes(c)));
    const pref = segs.filter((s) => s === 't2' || s === 't3');
    pmState.A.segs = new Set(pref.length ? pref : segs);
    pmState.B.segs = new Set(pref.length ? pref : segs);
  }

  const sw = (t) => (COMPOSITION_COLOUR && COMPOSITION_COLOUR[t] ? swatch(t) : '');
  const P = a.params || {};
  const truncN = peaks.filter((p) => p.m.truncated).length;
  const truncPct = Math.round((100 * truncN) / peaks.length);

  const grpUI = (k, g) => `
    <div style="flex:1;min-width:280px;border:1px solid var(--border);border-radius:8px;padding:10px 12px">
      <div style="font-weight:600;font-size:12px;margin-bottom:6px">Group ${k}</div>
      <div style="color:var(--text-muted);font-size:11px;margin-bottom:3px">classes</div>
      <div style="display:flex;flex-wrap:wrap;gap:3px 12px;margin-bottom:8px">
        ${pmChips(`pm-${k}-cls`, classes, g.classes, sw)}</div>
      <div style="color:var(--text-muted);font-size:11px;margin-bottom:3px">segments</div>
      <div style="display:flex;flex-wrap:wrap;gap:3px 12px;margin-bottom:8px">
        ${pmChips(`pm-${k}-seg`, segs, g.segs, null)}</div>
      <label style="font-size:11px;color:var(--text-muted)">side
        <select id="pm-${k}-side" style="margin-left:6px">
          <option value="both"${g.side === 'both' ? ' selected' : ''}>both</option>
          <option value="l"${g.side === 'l' ? ' selected' : ''}>left</option>
          <option value="r"${g.side === 'r' ? ' selected' : ''}>right</option>
        </select></label>
    </div>`;

  const nA = peaks.filter((p) => pmMatch(p, pmState.A)).length;
  const nB = peaks.filter((p) => pmMatch(p, pmState.B)).length;

  const summary = PM_METRICS.map((met) => {
    const va = pmValues(peaks, pmState.A, met);
    const vb = pmValues(peaks, pmState.B, met);
    const mw = pmMannWhitney(va, vb);
    const f = (v) => (Number.isFinite(v) ? n(v, 3) : '—');
    return `<tr><td>${pmLabel(met)}</td>
      <td class="num">${va.length}</td>
      <td class="num">${f(pmMedian(va))}</td>
      <td class="num" style="color:var(--text-muted)">${f(pmQ(va, 25))}–${f(pmQ(va, 75))}</td>
      <td class="num">${vb.length}</td>
      <td class="num">${f(pmMedian(vb))}</td>
      <td class="num" style="color:var(--text-muted)">${f(pmQ(vb, 25))}–${f(pmQ(vb, 75))}</td>
      <td class="num">${mw ? (mw.p < 0.001 ? '&lt;0.001' : n(mw.p, 3)) : '—'}</td></tr>`;
  }).join('');

  const recRows = PM_METRICS.map((met) => {
    const ra = pmPerRecording(peaks, pmState.A, met);
    const rb = pmPerRecording(peaks, pmState.B, met);
    const pairs = pmPairs(peaks, met).filter((x) => Number.isFinite(x[0]) && Number.isFinite(x[1]));
    const w = pmWilcoxon(pairs);
    const f = (v) => (Number.isFinite(v) ? n(v, 3) : '—');
    return `<tr><td>${pmLabel(met)}</td>
      <td class="num">${ra.length}</td><td class="num">${f(pmMedian(ra.map((x) => x.v)))}</td>
      <td class="num">${rb.length}</td><td class="num">${f(pmMedian(rb.map((x) => x.v)))}</td>
      <td class="num">${pairs.length}</td>
      <td class="num">${w ? (w.p < 0.001 ? '&lt;0.001' : n(w.p, 3)) : '—'}${
  w && w.exact ? '<span style="color:var(--text-muted)" title="exact">*</span>' : ''}</td></tr>`;
  }).join('');

  host.innerHTML = `${pmiHTML()}<div class="card">
    <h2>Peak metrics</h2>
    <p class="hint">Measurements of the individual peaks that the event
      detection found, grouped by the component each peak belongs to. Because
      the groups are built from the same peaks that formed the components,
      "the anterior burst's peaks in T2" means exactly what it says.</p>
    <p class="hint"><b>Amplitude is measured from one baseline for the whole
      trace</b> &mdash; its 2nd percentile &mdash; not from the level each
      event starts at. So a peak riding on a plateau, or on the decay of the
      one before it, is reported at its full height above that floor rather
      than at its own rise above the local level, and the two differ wherever
      events run together. The same floor sets <i>peak value</i>, which is the
      maximum <i>without</i> the baseline taken off.</p>

    ${!P.alsOn && P.baselineMode !== 'local' ? `<div class="callout warn"><b>Drift
      removal is off, and a GLOBAL baseline assumes it is on.</b> The 2nd
      percentile of the whole trace is only a resting level once slow drift has
      been taken out. With drift left in, the threshold sits high relative to the
      local signal and the trace often never returns to it before the next
      event &mdash; <b>${truncN} of ${peaks.length} peaks (${truncPct}&percnt;)
      are flagged truncated</b> and drop out of duration and decay statistics.
      Two ways out: turn on <b>ALS drift</b>, which re-detects and so moves the
      peak and component counts; or set <b>amp base</b> to <b>local</b>, which
      measures each event from its own foot, leaves detection alone and cuts
      truncation here to around a fifth. Both are in the Events tab's
      <b>1 &middot; find peaks</b> row.</div>`
    : P.baselineMode === 'local' ? `<div class="hint">Amplitudes measured from
      each event's own foot (local baseline), so slow drift does not enter
      them${P.alsOn ? ', on top of ALS drift removal' : ' and ALS is not needed for them'}.
      ${truncPct}&percnt; of peaks truncated. The first peak of each trace has
      no preceding trough and keeps the global baseline.</div>`
    : `<div class="hint">Drift removed by ALS
      (&lambda;=${P.alsLam}, p=${P.alsP}, ${P.alsIters} iterations);
      ${truncN} of ${peaks.length} peaks (${truncPct}&percnt;) truncated and
      excluded from duration and decay.</div>`}

    <div style="display:flex;gap:12px;flex-wrap:wrap;margin:14px 0 6px">
      ${grpUI('A', pmState.A)}${grpUI('B', pmState.B)}</div>
    <div class="toolbar" style="margin-bottom:14px">
      <label style="font-size:12px;color:var(--text-muted)${
  pmState.view === 'segment' ? ';opacity:0.45' : ''}" title="${
  pmState.view === 'segment'
    ? 'Not used by the by-segment sheet, which always plots one median per recording: there is no pooled form of it, because a pooled dot per segment would discard the per-animal structure the sheet exists to show.'
    : 'What one point in the plots is.'}

'pooled peaks' plots every peak, which shows the shape and spread of the
distribution but treats peaks as independent observations when they are not.

'median per recording' plots one value per recording per group, which is the
unit that generalises to animals. The thin lines join the same recording's two
values, so a consistent within-animal shift is visible even when the two
distributions overlap.">plot
        <select id="pm-unit" style="margin-left:6px"${
  pmState.view === 'segment' ? ' disabled' : ''}>
          <option value="pooled"${pmState.unit === 'pooled' ? ' selected' : ''}>pooled peaks</option>
          <option value="perrec"${pmState.unit === 'perrec' ? ' selected' : ''}>median per recording</option>
        </select></label>
      <label style="font-size:12px;color:var(--text-muted)" title="Which sheet to
show.

'A vs B groups' compares two sets of events you define, with the segment as a
filter.

'by segment' plots each metric along the body, one dot per recording per
segment and a larger mark for the group median. Every class counts here: the
question is how a property varies along the animal.">sheet
        <select id="pm-view" style="margin-left:6px">
          <option value="groups"${pmState.view === 'groups' ? ' selected' : ''}>A vs B groups</option>
          <option value="segment"${pmState.view === 'segment' ? ' selected' : ''}>by segment</option>
        </select></label>
      <button class="icon-btn" id="pm-preset">anterior burst vs rest, T2+T3</button>
      <button class="icon-btn" id="pm-swap">swap A/B</button>
      <span style="color:var(--text-muted);font-size:12px">A: ${nA} peaks
        &middot; B: ${nB} peaks</span>
      <span style="flex:1"></span>
      <button class="icon-btn" id="pm-csv">CSV</button>
      <button class="icon-btn" id="pm-pdf">PDF</button>
    </div>

    <details id="pm-yr-box" style="margin:0 0 10px"${pmState.yrOpen ? ' open' : ''}>
      <summary style="cursor:pointer;font-size:12px;color:var(--text-secondary)">
        y-axis ranges <span id="pm-yr-sum">${pmRangeNote()}</span></summary>
      <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(230px,1fr));
                  gap:6px 16px;margin-top:8px;font-size:12px">
        ${PM_METRICS.map((met) => {
    const r = pmState.yr[met.key] || {};
    return `<label style="display:flex;align-items:center;gap:6px">
          <span style="flex:1;color:var(--text-muted)">${pmLabel(met)}</span>
          <input type="number" step="any" class="pm-yr" data-k="${met.key}" data-b="min"
            value="${Number.isFinite(r.min) ? r.min : ''}" placeholder="auto"
            style="width:72px">
          <input type="number" step="any" class="pm-yr" data-k="${met.key}" data-b="max"
            value="${Number.isFinite(r.max) ? r.max : ''}" placeholder="auto"
            style="width:72px"></label>`;
  }).join('')}
      </div>
      <div class="hint" style="margin-top:6px">Leave a box empty for an axis
        fitted to the data. A fixed limit is kept even when it clips a point
        &mdash; the usual reason to fix an axis is to make two exports
        comparable, and widening it back to fit an outlier would defeat that.
        Points outside the axis are not drawn, and the panel says how many so a
        tight axis is never mistaken for a missing observation.</div>
    </details>

    <div class="plotwrap"><canvas class="plot" id="cv-pm"></canvas></div>

    ${pmState.view === 'segment' ? pmSegmentTable(peaks, segs) : `
    <table class="metrics" style="margin-top:18px">
      <caption>Pooled over all peaks</caption>
      <tr><th>metric</th>
        <th style="text-align:right">A n</th><th style="text-align:right">A median</th>
        <th style="text-align:right">A IQR</th>
        <th style="text-align:right">B n</th><th style="text-align:right">B median</th>
        <th style="text-align:right">B IQR</th>
        <th style="text-align:right">p</th></tr>
      ${summary}
    </table>
    <div class="callout"><b>The p column pools peaks and should not be
      reported.</b> Peaks within one animal are not independent observations:
      a recording contributing ninety peaks dominates the test, so this answers
      "do these two piles of peaks differ" rather than "do these kinds of event
      differ in larvae". It is here because the pooled distribution is what the
      plots show. The table below is the comparison that generalises &mdash;
      one median per recording, n = recordings &mdash; and is what a methods
      section should carry.</div>

    <table class="metrics" style="margin-top:14px">
      <caption>One median per recording</caption>
      <tr><th>metric</th>
        <th style="text-align:right">A recordings</th><th style="text-align:right">A median of medians</th>
        <th style="text-align:right">B recordings</th><th style="text-align:right">B median of medians</th>
        <th style="text-align:right">pairs</th><th style="text-align:right">p</th></tr>
      ${recRows}
    </table>
    <div class="hint">Paired Wilcoxon signed-rank over the recordings present in
      both groups; <span style="color:var(--text-muted)">*</span> marks an exact
      test (used up to 15 pairs). Each recording is its own control, which is
      why this is paired rather than a two-sample test. Note the floor: with
      <i>n</i> pairs the smallest two-sided p attainable is 2/2<sup><i>n</i></sup>,
      so eight recordings cannot go below 0.008 however cleanly they
      separate.</div>`}
  </div>
  ${pdfPreview('pm-tables', 'Tables, as the PDF carries them', `
    <div class="plotwrap"><canvas class="plot" id="cv-pm-tables"></canvas></div>`)}`;

  if (pmState.view === 'segment') pmDrawSegments(peaks, segs);
  else pmDrawFigure(peaks);
  // After the view has drawn, and for BOTH views: the tables differ between
  // them, and drawing this inside one of the two paths left the other view
  // exporting a figure with no tables behind it.
  pmDrawTables();
  pmWire(peaks, classes, segs);
  pmiWire();
  pmiDraw();
}

/** The by-segment sheet. */
function pmDrawSegments(peaks, segs) {
  const recNames = [...new Set(peaks.map((p) => p.rec))];
  const metrics = PM_SEG_ORDER.map((k) => PM_METRICS.find((m) => m.key === k)).filter(Boolean);
  /*
   * Where the thorax ends, read from the names present rather than assumed. A
   * recording that imaged abdomen only gets no divider at all, instead of one
   * drawn at the edge implying a thorax that was never recorded.
   */
  let dividerAfter = -1;
  for (let i = 0; i < segs.length; i++) if (String(segs[i]).startsWith('t')) dividerAfter = i;
  if (dividerAfter === segs.length - 1) dividerAfter = -1;
  const a = evResult;
  const units = a && a.isCSV
    ? (a.dff ? (a.dffPercent ? '% \u0394F/F\u2080' : '\u0394F/F\u2080') : 'intensity')
    : 'mV';
  drawSegmentPanels($('cv-pm'), {
    title: `Peak metrics along the body \u2014 ${recNames.length} recording`
      + `${recNames.length === 1 ? '' : 's'}, all classes`
      + `${pmState.A.side !== 'both' ? `, ${pmState.A.side === 'l' ? 'left' : 'right'} only` : ''}`
      + ' \u00b7 one dot per recording, large mark = group median',
    panels: metrics.map((m) => pmSegmentPanel(peaks, m, segs, recNames, units)),
    segs, dividerAfter, recNames,
    ...(pmExportCols ? { cols: pmExportCols } : {}),
  });
}

/**
 * Draw the figure only.
 *
 * Separate from the surrounding render because an axis limit changes nothing
 * else on the page, and rebuilding the panel to redraw one canvas takes the
 * focus out of the input being typed into — and, worse, removes the focused
 * node mid-render, which the browser reports as a blur-handler error. A
 * control the user types six numbers into has to survive being typed into.
 */
function pmDrawFigure(peaks) {
  const label = (g) => {
    const c = [...g.classes];
    const cs = c.length === 0 ? 'none' : c.length > 2 ? `${c.length} classes` : c.join(' + ');
    return `${cs} · ${[...g.segs].map((x) => x.toUpperCase()).join('/')}`;
  };
  const perRec = pmState.unit === 'perrec';
  drawDistributions($('cv-pm'), {
    cols: pmExportCols,
    title: `Peak metrics — A: ${label(pmState.A)}  vs  B: ${label(pmState.B)}`
      + (perRec ? '  ·  one median per recording' : '  ·  pooled peaks'),
    groupColours: [cssVar('--series-1'), cssVar('--series-4')],
    // Bigger marks in the per-recording view: a handful of points carrying the
    // whole comparison should not be drawn at the size used for a thousand.
    pointSize: perRec ? 2.6 : 1.5,
    panels: PM_METRICS.map((met) => {
      const yr = pmState.yr[met.key] || {};
      if (!perRec) {
        return { label: pmLabel(met), yMin: yr.min, yMax: yr.max, groups: [
          { name: 'A', values: pmValues(peaks, pmState.A, met) },
          { name: 'B', values: pmValues(peaks, pmState.B, met) }] };
      }
      const pairs = pmPairs(peaks, met);
      return {
        label: pmLabel(met), yMin: yr.min, yMax: yr.max,
        groups: [
          { name: 'A', values: pairs.map((x) => x[0]) },
          { name: 'B', values: pairs.map((x) => x[1]) },
        ],
        pairs,
      };
    }),
  });
}

/** Hook up the tab's controls. Re-run after every render, since it rebuilds. */
function pmWire(peaks, classes, segs) {
  const bind = (cls, set) => {
    for (const cb of document.querySelectorAll(`.${cls}`)) {
      cb.addEventListener('change', (e) => {
        const v = e.target.dataset.v;
        if (e.target.checked) set().add(v); else set().delete(v);
        renderPeakMetrics();
      });
    }
  };
  bind('pm-A-cls', () => pmState.A.classes);
  bind('pm-B-cls', () => pmState.B.classes);
  bind('pm-A-seg', () => pmState.A.segs);
  bind('pm-B-seg', () => pmState.B.segs);
  for (const k of ['A', 'B']) {
    const sel = $(`pm-${k}-side`);
    if (sel) sel.addEventListener('change', (e) => { pmState[k].side = e.target.value; renderPeakMetrics(); });
  }
  if ($('pm-preset')) {
    $('pm-preset').addEventListener('click', () => {
      const ant = classes.includes('Anterior burst') ? ['Anterior burst'] : classes.slice(0, 1);
      const pref = segs.filter((s) => s === 't2' || s === 't3');
      const use = new Set(pref.length ? pref : segs);
      pmState.A = { classes: new Set(ant), segs: use, side: 'both' };
      pmState.B = { classes: new Set(classes.filter((c) => !ant.includes(c))),
        segs: new Set(use), side: 'both' };
      renderPeakMetrics();
    });
  }
  for (const inp of document.querySelectorAll('.pm-yr')) {
    /*
     * 'input' as well as 'change': a number field commits on change only when
     * it loses focus, so a value typed and then followed straight by a click
     * on Export would never reach the figure being exported. Redrawing per
     * keystroke is affordable here — it is one canvas and no re-analysis.
     */
    for (const ev of ['input', 'change']) inp.addEventListener(ev, (e) => {
      const k = e.target.dataset.k, b = e.target.dataset.b;
      const v = e.target.value.trim();
      if (!pmState.yr[k]) pmState.yr[k] = {};
      pmState.yr[k][b] = v === '' ? undefined : Number(v);
      pmState.yrOpen = true;
      // Canvas only: see pmDrawFigure. The one other thing an axis limit
      // changes is the summary line, updated in place.
      if (pmState.view === 'segment') pmDrawSegments(peaks, pmSegments(peaks));
      else pmDrawFigure(peaks);
      const sum = $('pm-yr-sum');
      if (sum) sum.innerHTML = pmRangeNote();
    });
  }
  if ($('pm-yr-box')) {
    $('pm-yr-box').addEventListener('toggle', (e) => { pmState.yrOpen = e.target.open; });
  }
  if ($('pm-view')) {
    $('pm-view').addEventListener('change', (e) => {
      pmState.view = e.target.value; renderPeakMetrics();
    });
  }
  if ($('pm-unit')) {
    $('pm-unit').addEventListener('change', (e) => {
      pmState.unit = e.target.value; renderPeakMetrics();
    });
  }
  if ($('pm-swap')) {
    $('pm-swap').addEventListener('click', () => {
      const t = pmState.A; pmState.A = pmState.B; pmState.B = t;
      renderPeakMetrics();
    });
  }
  if ($('pm-csv')) $('pm-csv').addEventListener('click', () => pmExportCSV(peaks));
  if ($('pm-pdf')) {
    $('pm-pdf').addEventListener('click',
      () => exportFigure('pdf', {
        name: 'peak_metrics', a4: true,
        /*
         * Recorded two columns wide at a width that makes the sheet taller
         * than it is wide, which is what puts it on a PORTRAIT page: the
         * exporter picks orientation from the figure's own aspect, so the way
         * to ask for portrait is to hand it a portrait figure.
         */
        captureWidth: 680,
        exportLayout: (on) => { pmExportCols = on ? 2 : 0; },
        // Figure first, then its tables, on their own sheets.
        sheets: [['cv-pm'], ['cv-pm-tables']],
      }));
  }
}

/**
 * One row per measured peak, with its group membership resolved.
 *
 * The whole table is written, not only the selected groups: the point of an
 * export is that someone can redo the grouping in R or Python without coming
 * back here, and a file filtered to the current selection cannot answer the
 * next question. `group` records what the selection was at the time.
 */
function pmExportCSV(peaks) {
  const cols = ['recording', 'segment', 'side', 'component', 'class', 'group',
    'peak_time_s', 'frame', 'baseline', 'amplitude', 'peak_value',
    'onset_s', 'offset_s', 'duration_s', 'rise_s', 'decay_s', 'truncated',
    'prev_interval_s', 'next_interval_s'];
  const num = (v) => (Number.isFinite(v) ? String(Math.round(v * 1e6) / 1e6) : '');
  const rows = peaks.map((p) => {
    const g = pmMatch(p, pmState.A) ? 'A' : pmMatch(p, pmState.B) ? 'B' : '';
    return [p.rec, p.seg, p.side, p.comp === null ? '' : p.comp, p.cls, g,
      num(p.t), p.frame, num(p.m.baseline), num(p.m.amplitude), num(p.m.value),
      num(p.m.onT), num(p.m.offT), num(p.m.duration), num(p.m.riseTime),
      num(p.m.decayTime), p.m.truncated ? '1' : '0',
      num(p.m.prevInterval), num(p.m.nextInterval)]
      .map((x) => (/[",\n]/.test(String(x)) ? `"${String(x).replace(/"/g, '""')}"` : x))
      .join(',');
  });
  const csv = `${cols.join(',')}\n${rows.join('\n')}\n`;
  download(`peak_metrics_${stamp()}.csv`, new Blob([csv], { type: 'text/csv' }));
  $('status').textContent = `exported ${peaks.length} measured peaks`;
}
