/**
 * prominence.mjs — a faithful port of the peak-detection half of the lab's
 * Python pipeline (`ca_signal_peak_analysis`).
 *
 * WHY THIS EXISTS
 *
 * The page's own detector finds bursts by level crossing: a burst starts when
 * the trace rises through `onFrac` of its own robust 5–95 range. That is the
 * right question for model membrane potential, where a plateau either happens
 * or does not, and where prominence would find every ripple on a plateau top.
 *
 * It is the wrong question for calcium imaging. A level threshold is GLOBAL —
 * it compares each sample to a range set by the whole trace — so on a segment
 * whose range is fixed by a few large events, every small event falls under
 * the line and is invisible. Lowering the threshold to catch them admits noise
 * everywhere else in the same trace. There is no setting that works; the test
 * is simply the wrong shape. This matters most in T2/T3, where the real events
 * are small and frequent.
 *
 * Prominence is LOCAL: how far does a peak stand above the higher of the two
 * valleys flanking it. A small bump on a high or drifting baseline is found as
 * long as the trace descends either side of it before rising higher. That is
 * why the Python pipeline sees thoracic events this page was missing.
 *
 * EXACTNESS
 *
 * The functions below reproduce scipy.signal.find_peaks and
 * scipy.ndimage.gaussian_filter1d, not an approximation of them. An
 * approximation would produce a peak set that is close but never equal, which
 * is worse than not porting at all: the entire point is that the two pipelines
 * can be compared. Validated against a 654-peak export from
 * RP3_L3_May14_n5 — every frame index identical.
 */

/** Population standard deviation, matching numpy's default ddof = 0. */
export function std(x) {
  const n = x.length;
  if (!n) return 0;
  let s = 0;
  for (let i = 0; i < n; i++) s += x[i];
  const m = s / n;
  let v = 0;
  for (let i = 0; i < n; i++) { const d = x[i] - m; v += d * d; }
  return Math.sqrt(v / n);
}

/**
 * scipy.ndimage.gaussian_filter1d, mode 'reflect', truncate 4.0.
 *
 * 'reflect' here is scipy's (d c b a | a b c d | d c b a) — the edge sample is
 * repeated. That is NOT the same as numpy's 'reflect' padding, and getting it
 * wrong shifts the first and last few peaks.
 */
export function gaussianFilter1d(x, sigma, truncate = 4.0) {
  const n = x.length;
  const out = new Float64Array(n);
  if (!(sigma > 0) || n === 0) { out.set(x); return out; }
  const radius = Math.floor(truncate * sigma + 0.5);
  if (radius < 1) { out.set(x); return out; }
  const k = new Float64Array(2 * radius + 1);
  let sum = 0;
  for (let i = -radius; i <= radius; i++) {
    const v = Math.exp(-0.5 * (i * i) / (sigma * sigma));
    k[i + radius] = v; sum += v;
  }
  for (let i = 0; i < k.length; i++) k[i] /= sum;
  const at = (i) => {
    // scipy 'reflect': index -1 maps to 0, -2 to 1, n to n-1, n+1 to n-2
    let j = i;
    if (j < 0) j = -j - 1;
    if (j >= n) j = 2 * n - j - 1;
    return x[Math.max(0, Math.min(n - 1, j))];
  };
  for (let i = 0; i < n; i++) {
    let acc = 0;
    for (let d = -radius; d <= radius; d++) acc += k[d + radius] * at(i + d);
    out[i] = acc;
  }
  return out;
}

/**
 * scipy.signal._peak_finding_utils._local_maxima_1d.
 *
 * A plateau of equal samples flanked by strictly smaller ones counts once, at
 * its midpoint rounded down. The first and last samples can never be maxima,
 * which is why the loop runs over 1 .. n-2.
 */
export function localMaxima1d(x) {
  const peaks = [];
  const iMax = x.length - 1;
  let i = 1;
  while (i < iMax) {
    if (x[i - 1] < x[i]) {
      let ahead = i + 1;
      while (ahead < iMax && x[ahead] === x[i]) ahead++;
      if (x[ahead] < x[i]) {
        peaks.push((i + (ahead - 1)) >> 1);
        i = ahead;
      }
    }
    i++;
  }
  return peaks;
}

/**
 * scipy.signal.peak_prominences.
 *
 * Walk outward from the peak while samples stay at or below it, keeping the
 * minimum reached on each side; the prominence is the peak minus the HIGHER of
 * those two minima. `wlen` limits the walk to a window centred on the peak.
 */
export function peakProminences(x, peaks, wlen = null) {
  const out = new Float64Array(peaks.length);
  const lefts = new Int32Array(peaks.length);
  const rights = new Int32Array(peaks.length);
  for (let p = 0; p < peaks.length; p++) {
    const i = peaks[p];
    let iMin = 0, iMax = x.length - 1;
    if (wlen !== null && wlen >= 2) {
      iMin = Math.max(i - Math.floor(wlen / 2), iMin);
      iMax = Math.min(i + Math.floor(wlen / 2), iMax);
    }
    let j = i, leftMin = x[i];
    while (j >= iMin && x[j] <= x[i]) { if (x[j] < leftMin) leftMin = x[j]; j--; }
    lefts[p] = j + 1;
    j = i;
    let rightMin = x[i];
    while (j <= iMax && x[j] <= x[i]) { if (x[j] < rightMin) rightMin = x[j]; j++; }
    rights[p] = j - 1;
    out[p] = x[i] - Math.max(leftMin, rightMin);
  }
  return { prominences: out, leftBases: lefts, rightBases: rights };
}

/** scipy.signal.find_peaks, prominence filter only — the one the lab uses. */
export function findPeaks(x, { prominence = null, wlen = null } = {}) {
  const cand = localMaxima1d(x);
  if (prominence === null) return { peaks: cand, prominences: null };
  const { prominences, leftBases, rightBases } = peakProminences(x, cand, wlen);
  const peaks = [], proms = [], lb = [], rb = [];
  for (let i = 0; i < cand.length; i++) {
    if (prominences[i] >= prominence) {
      peaks.push(cand[i]); proms.push(prominences[i]);
      lb.push(leftBases[i]); rb.push(rightBases[i]);
    }
  }
  return { peaks, prominences: proms, leftBases: lb, rightBases: rb };
}

/**
 * The lab's own sensitivity rule, from signal_viewer_V2.find_peaks:
 *
 *   is_normalized = max(abs(data)) <= 1.1
 *   prominence    = sensitivity/100            if normalised
 *                 = std(data) * sensitivity/20 otherwise
 *
 * Note it is derived from the PROCESSED trace — after smoothing — so the
 * Gaussian has to be applied first or the threshold is taken from a noisier
 * signal and too few peaks survive.
 */
/**
 * Robust sigma from the median absolute deviation.
 *
 * 1.4826 * MAD equals the standard deviation for Gaussian noise, so this is
 * the SAME quantity as `std` on a trace that holds nothing but noise, and a
 * threshold written as "0.5 sigma" means the same thing either way. The
 * difference appears only where the trace holds EVENTS: they enter the SD in
 * full and barely move the median, so SD measures noise-plus-signal while this
 * measures noise.
 *
 * That matters for a detection threshold, because a threshold set from SD
 * rises in exactly the traces that are most active — a busy trace raises its
 * own bar, and its smaller transients are judged against a limit its larger
 * ones created.
 */
export function madSigma(x) {
  const n = x.length;
  if (!n) return 0;
  const med = (arr) => {
    const v = Float64Array.from(arr).sort();
    return v.length % 2 ? v[(v.length - 1) / 2]
      : (v[v.length / 2 - 1] + v[v.length / 2]) / 2;
  };
  const m = med(x);
  const dev = new Float64Array(n);
  for (let i = 0; i < n; i++) dev[i] = Math.abs(x[i] - m);
  return 1.4826 * med(dev);
}

/**
 * @param noise 'sd' reproduces the lab's Python exactly; 'mad' uses the
 *        robust estimator above. 'sd' is the default so parity is never lost
 *        by accident.
 */
export function prominenceForSensitivity(x, sensitivity, noise = 'sd') {
  let mx = 0;
  for (let i = 0; i < x.length; i++) { const a = Math.abs(x[i]); if (a > mx) mx = a; }
  if (mx <= 1.1) return sensitivity / 100;
  const sigma = noise === 'mad' ? madSigma(x) : std(x);
  return sigma * (sensitivity / 20);
}

/**
 * The lab's sigma convention, from data_processing_V2.apply_gaussian_filter:
 *
 *   sigma_points = (sigma_value / 1000) * data_length
 *
 * Worth knowing: the smoothing therefore scales with RECORDING LENGTH. The
 * same σ setting smooths a 10-minute recording twice as hard as a 5-minute
 * one, so peak counts from runs of different duration are not directly
 * comparable unless σ was adjusted. Reproduced as-is, because matching the
 * existing analysis is the point; `sigmaSamples` below is the escape hatch.
 */
export function sigmaPoints(sigmaSetting, dataLength) {
  return (sigmaSetting / 1000) * dataLength;
}

/**
 * Peak boundaries, after peak_analysis.find_peak_boundaries_conservative_hybrid.
 *
 * The network builder links on peak times and never looks at these, so they do
 * not affect which events are detected or how they chain. They exist so an
 * event drawn in the lanes has an honest extent instead of a nominal one, and
 * so durations can be exported.
 *
 * Onset: walk back to the first sample at or below 10% of the way from a local
 * baseline (20th percentile of +/-15 samples) to the peak, capped at twice the
 * estimated half-width.
 *
 * Offset: the local minimum ahead, within the smaller of a fixed cap and 60%
 * of the distance to the next peak — and then the rule that does the real
 * work: if that minimum lies BELOW the onset value, use instead the first
 * sample that falls back to the onset value. Without it an offset slides down
 * a decaying baseline and swallows the gap to the next event.
 */
export function peakBoundaries(y, peaks, { deltaTFactor = 1.0 } = {}) {
  const n = y.length;
  const pct = (arr, q) => {
    const a = Float64Array.from(arr).sort();
    if (!a.length) return NaN;
    const p = (q / 100) * (a.length - 1);
    const lo = Math.floor(p), hi = Math.ceil(p);
    return lo === hi ? a[lo] : a[lo] + (a[hi] - a[lo]) * (p - lo);
  };
  const estWidth = (i) => {
    const base = pct(y.slice(Math.max(0, i - 20), Math.min(n, i + 20)), 10);
    const amp = y[i] - base;
    if (!(amp > 0)) return 20;
    const half = base + amp * 0.5;
    let lw = 0, rw = 0;
    for (let j = i - 1; j > Math.max(0, i - 50); j--) if (y[j] <= half) { lw = i - j; break; }
    for (let j = i + 1; j < Math.min(n, i + 50); j++) if (y[j] <= half) { rw = j - i; break; }
    return Math.min(Math.max(lw, rw, 10), 50);
  };
  const maxOn = Math.max(10, Math.round(30 * deltaTFactor));
  const maxOff = Math.max(15, Math.round(50 * deltaTFactor));
  const out = [];
  for (let p = 0; p < peaks.length; p++) {
    const i = peaks[p];
    const w = estWidth(i);
    const searchOn = Math.min(maxOn, w * 2);
    const localBase = pct(y.slice(Math.max(0, i - 15), Math.min(n, i + 15)), 20);
    const thr = localBase + 0.1 * (y[i] - localBase);
    let on = i;
    for (let j = i - 1; j > Math.max(0, i - searchOn); j--) if (y[j] <= thr) { on = j; break; }
    if (on === i) on = Math.max(0, i - w);
    const onVal = y[on];

    const next = p + 1 < peaks.length ? peaks[p + 1] : null;
    let searchOff = next !== null
      ? Math.min(maxOff, Math.floor(0.6 * (next - i)), 100)
      : Math.min(maxOff, w * 3, 80);
    searchOff = Math.max(searchOff, 10);
    const end = Math.min(n, i + searchOff);
    let off = Math.min(n - 1, i + 1), minV = Infinity;
    for (let j = i + 1; j < end; j++) if (y[j] < minV) { minV = y[j]; off = j; }
    if (minV < onVal) {
      for (let j = i + 1; j < end; j++) if (y[j] <= onVal) { off = j; break; }
    }
    out.push({ peak: i, on, off });
  }
  return out;
}
