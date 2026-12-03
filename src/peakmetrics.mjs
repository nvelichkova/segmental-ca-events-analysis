/**
 * Peak measurement: drift removal, and the per-peak metrics.
 *
 * This module exists to reproduce the lab's peak-picking GUI, whose metric
 * definitions differ from the ones `prominence.mjs` uses for event boundaries.
 * The two are kept apart on purpose:
 *
 *   `peakBoundaries` (prominence.mjs) decides how wide an event is DRAWN in
 *   the lanes and how long a component lasts. Changing it moves the picture
 *   and the component durations.
 *
 *   `peakMetrics` (here) decides what an amplitude and a duration ARE when
 *   they are reported as measurements. Changing it moves the numbers in a
 *   results table and nothing else.
 *
 * Conflating them would mean that a change made to tidy up a drawing silently
 * rewrote published measurements, so they stay separate even though both
 * find an onset and an offset.
 */

import { gaussianFilter1d, std } from './prominence.mjs';
// The same linear-interpolated percentile the readouts use, which is also
// numpy.percentile's default — the baseline here has to agree with the lab's
// Python to the last decimal, so it must not be a second implementation.
import { percentile } from './numeric.mjs';

/**
 * Solve (W + lam * D2'D2) z = W y for z, where D2 is the second difference.
 *
 * The matrix is symmetric positive definite and PENTADIAGONAL — five bands —
 * because D2'D2 reaches two samples either side. So this is a banded Cholesky
 * with bandwidth 2 rather than a general solve: O(n) instead of O(n^3), which
 * is the difference between a baseline that appears instantly on a 4,000-frame
 * recording and one that locks the page for a minute.
 *
 * Written out by hand rather than with a matrix library because the band
 * structure is fixed and known; a general sparse solver would spend more
 * effort discovering that structure than using it.
 */
function solvePenta(w, lam, y) {
  const n = y.length;
  // Band storage: d[i] = diagonal, e[i] = first superdiagonal, f[i] = second.
  const d = new Float64Array(n), e = new Float64Array(n), f = new Float64Array(n);
  /*
   * D2'D2 for the interior is the stencil [1, -4, 6, -4, 1]; the first two and
   * last two rows are the truncated versions. Spelling them out is what keeps
   * this identical to scipy's sparse construction at the edges, where a
   * "near enough" stencil would bend the baseline upward over the first few
   * frames and inflate every early amplitude.
   */
  for (let i = 0; i < n; i++) {
    let dd;
    if (i === 0 || i === n - 1) dd = 1;
    else if (i === 1 || i === n - 2) dd = 5;
    else dd = 6;
    d[i] = w[i] + lam * dd;
  }
  for (let i = 0; i < n - 1; i++) {
    const ee = (i === 0 || i === n - 2) ? -2 : -4;
    e[i] = lam * ee;
  }
  for (let i = 0; i < n - 2; i++) f[i] = lam * 1;

  // Cholesky in place: L has the same two bands.
  const l1 = new Float64Array(n), l2 = new Float64Array(n), dg = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    let s = d[i];
    if (i >= 1) s -= l1[i - 1] * l1[i - 1] * dg[i - 1];
    if (i >= 2) s -= l2[i - 2] * l2[i - 2] * dg[i - 2];
    dg[i] = s;
    if (i + 1 < n) {
      let t = e[i];
      if (i >= 1) t -= l2[i - 1] * l1[i - 1] * dg[i - 1];
      l1[i] = t / s;
    }
    if (i + 2 < n) l2[i] = f[i] / s;
  }
  // Forward substitution, L u = Wy
  const u = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    let s = w[i] * y[i];
    if (i >= 1) s -= l1[i - 1] * dg[i - 1] * u[i - 1];
    if (i >= 2) s -= l2[i - 2] * dg[i - 2] * u[i - 2];
    u[i] = s / dg[i];
  }
  // Back substitution, L' z = u
  const z = new Float64Array(n);
  for (let i = n - 1; i >= 0; i--) {
    let s = u[i];
    if (i + 1 < n) s -= l1[i] * z[i + 1];
    if (i + 2 < n) s -= l2[i] * z[i + 2];
    z[i] = s;
  }
  return z;
}

/**
 * Asymmetric Least Squares baseline (Eilers & Boelens).
 *
 * A flexible curve is fitted to the trace and residuals are reweighted so that
 * points ABOVE the curve — the calcium transients — are almost ignored, while
 * points below it pull the curve down. After a few iterations the curve traces
 * the drifting resting level and passes under the events rather than through
 * them.
 *
 * `lam` sets stiffness and `p` the asymmetry. The defaults are the lab's:
 * 1e5 and 0.01, ten iterations.
 */
export function alsBaseline(y, { lam = 1e5, p = 0.01, iters = 10 } = {}) {
  const n = y.length;
  const w = new Float64Array(n).fill(1);
  let z = Float64Array.from(y);
  for (let k = 0; k < iters; k++) {
    z = solvePenta(w, lam, y);
    for (let i = 0; i < n; i++) w[i] = y[i] > z[i] ? p : 1 - p;
  }
  return z;
}

/** Trace with ALS drift removed; returns a copy, never the input. */
export function removeDrift(y, opts) {
  const z = alsBaseline(y, opts);
  const out = new Float64Array(y.length);
  for (let i = 0; i < y.length; i++) out[i] = y[i] - z[i];
  return out;
}

/**
 * Smoothing width in SAMPLES, from a setting and its unit.
 *
 * `relative` is the page's original convention, where the width is a
 * thousandth of the recording length. It keeps a figure looking the same
 * whatever the recording, which is useful for a quick look and wrong for
 * measurement: the same setting smooths a 4,000-frame recording five times
 * harder than an 800-frame one, so amplitudes and durations pooled across
 * recordings of different lengths are not comparable.
 *
 * `frames` and `seconds` are absolute and are what a methods section can
 * state. Measurement work should use one of those.
 */
export function smoothingSamples(sigma, unit, { n, fps }) {
  if (unit === 'frames') return sigma;
  if (unit === 'seconds') return sigma * (fps || 1);
  return (sigma / 1000) * n;
}

/**
 * Per-peak metrics, after the lab's peak-picking GUI.
 *
 * Baseline is the 2nd percentile of the WHOLE trace, not a local window. In a
 * recording with closely spaced events there is no quiet neighbourhood to
 * measure a local baseline in — the inter-peak intervals are short and higher
 * percentiles are contaminated by the tails of neighbouring peaks — so a low
 * global percentile is the robust choice.
 *
 * Onset and offset are the 30% crossings either side of the maximum. The
 * offset search stops at the minimum between this peak and the next: if the
 * signal has not come back down to 30% by then, the following event is already
 * rising and the decay has been cut short. Such a peak keeps its amplitude,
 * which is still sound, but is flagged `truncated` and must be left out of
 * duration statistics — a truncated duration is not a short event, it is an
 * unmeasured one.
 *
 * @param y      the trace metrics are measured on (smoothed, drift-removed)
 * @param peaks  frame indices of the maxima, ascending
 * @param t      time per frame, seconds
 */
export function peakMetrics(y, peaks, t, {
  threshold = 0.30, baselinePct = 2,
  baselineMode = 'global', localWinS = 0.4, localPct = 25,
} = {}) {
  const n = y.length;
  const base = percentile(y, baselinePct);
  const dt = (t && t.length > 1) ? (t[1] - t[0]) : 0.2;
  /*
   * LOCAL baseline: the foot this event rose from, not the floor of the
   * recording.
   *
   * Taken as a low percentile of a short window centred on the trough before
   * the peak, never the single lowest sample — one sample is an estimate of
   * the noise, not of a level, and using it would make every amplitude a
   * little too large by exactly one noise excursion.
   *
   * The trough is used rather than the onset because the onset is defined as
   * a fraction of the amplitude, and the amplitude is what this is being
   * measured for: anchoring one to the other would close the definition on
   * itself. The trough is fixed by the trace alone, so the chain runs
   * trough -> baseline -> amplitude -> threshold -> onset and never loops.
   */
  const halfW = Math.max(2, Math.round((localWinS / 2) / Math.max(dt, 1e-9)));
  const localBase = (trough) => {
    const a = Math.max(0, trough - halfW), b = Math.min(n, trough + halfW + 1);
    return percentile(Float64Array.prototype.slice.call(y, a, b), localPct);
  };
  const at = (i) => (t && t[i] !== undefined ? t[i] : i * dt);
  const out = [];
  for (let k = 0; k < peaks.length; k++) {
    const i = peaks[k];

    // The trough between this peak and its neighbours bounds both searches.
    let loBound = 0;
    if (k > 0) {
      let m = peaks[k - 1], mv = Infinity;
      for (let j = peaks[k - 1]; j <= i; j++) if (y[j] < mv) { mv = y[j]; m = j; }
      loBound = m;
    }
    /*
     * The first peak has no preceding trough, so there is no foot to measure
     * and it keeps the global baseline. Flagged rather than fudged: one peak
     * per trace measured by a different rule is worth being able to find.
     */
    const localHere = baselineMode === 'local' && k > 0;
    const myBase = localHere ? localBase(loBound) : base;
    const amp = y[i] - myBase;
    const thr = myBase + threshold * amp;
    let hiBound = n - 1;
    if (k < peaks.length - 1) {
      let m = i, mv = Infinity;
      for (let j = i; j <= peaks[k + 1]; j++) if (y[j] < mv) { mv = y[j]; m = j; }
      hiBound = m;
    }

    let on = loBound, onFound = false;
    for (let j = i - 1; j >= loBound; j--) {
      if (y[j] <= thr) { on = j; onFound = true; break; }
    }
    let off = hiBound, truncated = true;
    for (let j = i + 1; j <= hiBound; j++) {
      if (y[j] <= thr) { off = j; truncated = false; break; }
    }

    out.push({
      peakIndex: i,
      peakT: at(i),
      baseline: myBase,
      baselineLocal: localHere,
      amplitude: amp,
      /*
       * The part of the amplitude the measured times actually cover.
       *
       * Onset and offset are the `threshold` crossings, so a rise time spans
       * 30→100% of the climb while `amplitude` spans 0→100%. A rate built
       * from the two as they stand divides a height by the time taken to
       * cover only part of it, and comes out about 1.43x steeper than any
       * slope on the trace. This is that height restricted to the interval
       * that was timed, so a rate made from it is a mean slope over exactly
       * the stretch it was measured on.
       *
       * Derived from `threshold` rather than written as 0.7, so that if the
       * crossing fraction ever moves the rates follow it instead of silently
       * keeping a constant that no longer matches.
       */
      ampTraversed: amp * (1 - threshold),
      value: y[i],
      onIndex: on, offIndex: off,
      onT: at(on), offT: at(off),
      // Null rather than a number when the event was cut short, so a truncated
      // peak cannot be averaged in by a caller that forgot to check the flag.
      duration: truncated ? null : at(off) - at(on),
      riseTime: onFound ? at(i) - at(on) : null,
      decayTime: truncated ? null : at(off) - at(i),
      truncated,
      // Gaps to the neighbouring maxima; the first and last have only one.
      prevInterval: k > 0 ? at(i) - at(peaks[k - 1]) : null,
      nextInterval: k < peaks.length - 1 ? at(peaks[k + 1]) - at(i) : null,
    });
  }
  return out;
}

/**
 * The full measurement pipeline for one trace.
 *
 * Detection is NOT done here. The peaks are handed in, because they are the
 * same peaks that built the components — measuring a different set would make
 * "the anterior burst's peaks" meaningless.
 */
export function measureTrace(raw, peaks, t, {
  sigma = 2.5, sigmaUnit = 'frames', fps = 5, als = true,
  lam = 1e5, p = 0.01, iters = 10, threshold = 0.30, baselinePct = 2,
} = {}) {
  const n = raw.length;
  const w = smoothingSamples(sigma, sigmaUnit, { n, fps });
  let y = w > 0 ? gaussianFilter1d(raw, w) : Float64Array.from(raw);
  if (als) y = removeDrift(y, { lam, p, iters });
  return { y, metrics: peakMetrics(y, peaks, t, { threshold, baselinePct }), sd: std(y) };
}
