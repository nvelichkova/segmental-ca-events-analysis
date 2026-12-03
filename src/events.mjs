/**
 * events.mjs — motor-event classification.
 *
 * Deliberately unit-agnostic: it takes a (segment x time) matrix and nothing
 * else, so model membrane potential, model ΔF/F₀ and a recorded imaging trace
 * all go through identical code. That is the point — a transition matrix is
 * only a model-versus-data comparison if both sides were labelled by the same
 * criteria.
 *
 * Pipeline
 *   1. normalise each segment trace against its own robust range
 *   2. detect bursts per segment: hysteresis, minimum duration, refractory
 *   3. chain bursts across adjacent segments into propagation events
 *   4. classify each chain by direction and extent
 *   5. detect bilateral asymmetry events from a left-right difference
 *   6. transition matrix over the ordered event sequence
 */
import {
  gaussianFilter1d, findPeaks, prominenceForSensitivity, sigmaPoints, peakBoundaries,
  localMaxima1d, peakProminences,
} from './prominence.mjs';
import { removeDrift, peakMetrics, smoothingSamples } from './peakmetrics.mjs';
import {
  buildActivityNetwork, classifyComponents, componentAsymmetry,
  FLOW_TO_COMPOSITION, FLOW_TO_COARSE, segPosition,
} from './netbuilder.mjs';

export const EVENT_TYPES =['forward', 'backward', 'posterior burst', 'anterior burst', 'asymmetry'];

/**
 * The coarse scheme points at the SAME variables as the fine one, so a class
 * keeps its colour when the scheme is switched. The five coarse classes are
 * unions of the ten, and each takes the colour of its full-extent member:
 * forward and backward from the two full propagations, the two bursts from
 * their own legend entries. Using an unrelated series palette here, as this
 * did at first, meant 'backward' was green in one view and orange in the
 * other, which is a reason to misread a figure rather than a design choice.
 */
export const EVENT_COLOUR = {
  forward: '--evc-fwd-full',
  backward: '--evc-bwd-full',
  'posterior burst': '--evc-syn-post',
  'anterior burst': '--evc-syn-ant',
  asymmetry: '--evc-asym',
};

export const DEFAULT_PARAMS = {
  onFrac: 0.50,        // threshold, as a fraction of the robust range
  offFrac: 0.30,       // hysteresis: must fall below this to end a burst
  minDur: 0.15,        // s — shorter excursions are noise
  refractory: 1.0,     // s — minimum interval between bursts in one segment
  maxLag: 2.5,         // s — how far ahead to look in the adjacent segment
  minSpan: 4,          // segments — fewer than this is an abortive burst
  asymThr: 0.35,       // normalised units on the L−R difference
  asymRefrac: 1.5,     // s
  /*
   * How far outside a chain event's own span an asymmetry event may fall and
   * still be counted as co-occurring with it, in seconds. Asymmetry is
   * measured at the ANTERIOR pair while a wave takes time to travel, so a
   * strictly-within-span test would miss an asymmetry that begins just before
   * a backward wave reaches the segment it is measured at.
   */
  asymWindow: 0.5,
  /*
   * A segment flatter than this is treated as silent, in the TRACE'S OWN
   * UNITS. 0.02 suits dF/F0 and raw intensity; it is far too low for membrane
   * potential, where a 4.5 mV sub-threshold ripple is 225x the threshold and
   * gets normalised up into a full set of spurious "events". The caller is
   * responsible for setting this to match its units — the UI does so from the
   * read-out — because this module is deliberately unit-agnostic.
   */
  minRange: 0.02,
  /*
   * Thresholds for the CHAIN-BASED asymmetry measure (see chainAsymmetry).
   * They are separate from asymThr because they are different quantities in
   * different units — seconds, a fraction, and a count of segments — and a
   * single knob for all three would be a knob for none of them.
   */
  /*
   * PRESENCE threshold for the asymmetry test, on the two sides' SHARED scale.
   *
   * Separate from `onFrac` because the two normalise against different things.
   * `onFrac` is a fraction of one trace's own robust range and decides when
   * that trace is bursting. This is a fraction of the range of the two sides
   * POOLED for that segment, and decides whether a side took part at all — so
   * at 0.5 a contralateral response reaching 40% of its partner's amplitude is
   * scored as absent and the event is called unilateral, which is a strong
   * claim to make about a side that did respond. Lower this to require less of
   * the weaker side; it has no effect on how many peaks or events are found,
   * only on how the two sides are compared.
   *
   * Defaults to the old shared value so that existing analyses are unchanged.
   */
  asymOnFrac: 0.50,
  asymLag: 0.5,        // s — onset difference between the two sides, per segment
  asymAmp: 0.30,       // fraction — peak difference on the SHARED L/R scale
  asymExtent: 2,       // segments — difference in how far the two sides reach
  /*
   * Weak-peak rescue, as a FRACTION of the detector's own prominence
   * threshold. 1 is off and is the default.
   *
   * See the rescue block in networkAnalysis. Default off because it changes
   * which events are asymmetric and why, and a measurement should not quietly
   * become a different measurement on upgrade.
   */
  asymRescue: 1,
  /*
   * How the prominence threshold's sigma is estimated: 'sd' or 'mad'.
   *
   * 'sd' is the lab's Python and the default — changing it changes the peak
   * set, and therefore the components, the classes and every metric, so it is
   * never switched silently. 'mad' is the robust estimator; see madSigma.
   */
  noiseEst: 'sd',
  /*
   * Which baseline an AMPLITUDE is measured from: 'global' (the 2nd
   * percentile of the whole trace, the lab's Python) or 'local' (the foot the
   * event rose from). Measurement only — detection never uses it.
   */
  baselineMode: 'global',
  /*
   * Segments the asymmetry tests may look at: this segment and everything
   * ANTERIOR of it, '' for the whole animal. Posterior segments in a fillet
   * are often the worst-behaved part of the recording — the preparation is
   * pinned there, the tissue can sit at a different depth, and one side may
   * carry visibly more signal for reasons that have nothing to do with the
   * circuit. An asymmetry measured there is then a property of the
   * preparation.
   *
   * Restricting the tests is a statement about where the measurement is
   * trusted, so it is a detection parameter rather than a filter applied to
   * the results afterwards: a chain whose only asymmetric segments lie outside
   * the range comes out SYMMETRIC, and is still counted among the events of
   * its class.
   *
   * It restricts the tests ONLY. Detection, chaining and classification still
   * use every segment, so a wave that reached A6 is still a full propagation.
   */
  asymSegMax: '',
  /*
   * Measurement preprocessing. Off by default, because turning either on
   * re-detects: ALS lowers the noise floor, the prominence threshold is a
   * fraction of the signal's SD, and so the peak COUNT moves. On one lab
   * recording the same traces give 654 peaks as shipped and 833 with
   * sigma 2.5 frames and ALS. Neither is wrong, but they are not the same
   * analysis, and a component count validated against one does not carry over
   * to the other.
   */
  alsOn: false,        // remove slow drift before finding peaks
  alsLam: 1e5,         // stiffness of the fitted baseline
  alsP: 0.01,          // asymmetry: how little points above the curve count
  alsIters: 10,
  /*
   * How gaussSigma is read. 'relative' is this page's original convention, a
   * thousandth of the recording length, which keeps a figure looking the same
   * whatever the recording and is wrong for measurement — the same setting
   * smooths a 4,000-frame recording five times harder than an 800-frame one,
   * so amplitudes pooled across recordings of different lengths are not
   * comparable. 'frames' and 'seconds' are absolute and are what a methods
   * section can state.
   */
  sigmaUnit: 'relative',
  /*
   * Which detector finds the events in the first place.
   *
   * 'threshold' — level crossing on each trace's own robust range. Right for
   *   model membrane potential, where a plateau either happens or does not.
   * 'prominence' — scipy.signal.find_peaks, as the lab's Python pipeline runs
   *   it. Right for calcium imaging, where small events ride on a high or
   *   drifting baseline and a global level test cannot see them.
   *
   * The two are not interchangeable and neither is a better version of the
   * other; they suit different data. See prominence.mjs.
   */
  detector: 'threshold',
  sensitivity: 10,     // the lab's Peak Sensitivity, 1–50
  gaussOn: true,       // apply the Gaussian before detection
  gaussSigma: 0.2,     // the lab's sigma setting; samples = sigma/1000 * length
  /*
   * How detected events are grouped.
   *
   * 'onset'   — this page's own: chains on burst ONSET, one side at a time.
   * 'network' — the lab's network builder: a graph on PEAK time whose
   *             components span BOTH sides through symmetry links.
   *
   * These produce different objects, not different estimates of one object. A
   * chain is one side of one wave; a component is the whole bilateral event.
   */
  chainer: 'onset',
  propTol: 2.0,        // s — adjacent-segment link window, same side
  symTol: 0.2,         // s — left/right link window, same segment
  burstDuration: 1.0,  // s — a component shorter than this cannot be a wave
};

/** The four reasons a chain event can be bilaterally asymmetric. */
export const ASYM_REASONS = ['unilateral', 'weak', 'lag', 'amplitude', 'extent'];

export const ASYM_REASON_HELP = {
  unilateral: 'At least one segment of the chain crossed threshold on one side '
    + 'only. The strongest form — there is no comparison to make, the activity '
    + 'simply is not there on the other side.',
  lag: 'Both sides fired in a segment, but their onsets differ by more than '
    + 'asymLag. A wave running ahead on one side.',
  amplitude: 'Both sides fired, but the peaks differ by more than asymAmp of '
    + 'the larger, measured on the SHARED left/right scale.',
  extent: 'The two sides reach a different number of segments during the '
    + 'event, by at least asymExtent — a wave that dies early on one side.',
  weak: 'One side had no DETECTED peak in a segment, but a local maximum is '
    + 'there, within symTol of the other side\'s peak and above asymRescue of '
    + 'the detection threshold. The side responded; it was too faint for the '
    + 'detector, not absent. Fires only when weak-peak rescue is on, and '
    + 'replaces the unilateral call for that segment — absent and faint are '
    + 'different findings and should not share a count.',
};

function evPercentile(x, q) {
  const a = Float64Array.from(x).sort();
  if (!a.length) return NaN;
  const p = (q / 100) * (a.length - 1);
  const lo = Math.floor(p), hi = Math.ceil(p);
  return lo === hi ? a[lo] : a[lo] + (a[hi] - a[lo]) * (p - lo);
}

/** Scale a trace to its own robust 5–95 range, so units stop mattering. */
export function normaliseTrace(x) {
  const lo = evPercentile(x, 5), hi = evPercentile(x, 95);
  const d = hi - lo;
  const out = new Float64Array(x.length);
  if (!(d > 0)) return { y: out, range: 0 };
  for (let i = 0; i < x.length; i++) out[i] = (x[i] - lo) / d;
  return { y: out, range: d };
}

/** Bursts in one normalised trace: [{on, off, peak}] in seconds. */
export function detectBursts(y, t, p = DEFAULT_PARAMS) {
  const out = [];
  let inB = false, onT = 0, peak = -Infinity, peakT = 0;
  for (let i = 0; i < y.length; i++) {
    if (!inB) {
      if (y[i] >= p.onFrac) { inB = true; onT = t[i]; peak = y[i]; peakT = t[i]; }
    } else {
      if (y[i] > peak) { peak = y[i]; peakT = t[i]; }
      if (y[i] < p.offFrac) {
        inB = false;
        const dur = t[i] - onT;
        if (dur >= p.minDur) {
          const last = out[out.length - 1];
          if (last && onT - last.on < p.refractory) {
            last.off = t[i]; if (peak > last.peak) { last.peak = peak; last.peakT = peakT; }
          } else out.push({ on: onT, off: t[i], peak, peakT });
        }
      }
    }
  }
  if (inB) {
    const dur = t[t.length - 1] - onT;
    if (dur >= p.minDur) out.push({ on: onT, off: t[t.length - 1], peak, peakT });
  }
  return out;
}

/**
 * Bursts from the prominence detector, in the shape the chainer expects.
 *
 * The Python pipeline's own smoothing is applied first, because its threshold
 * is derived from the standard deviation of the SMOOTHED trace — taking it
 * from the raw one gives a larger threshold and too few peaks. Boundaries come
 * from the conservative-hybrid rules so that an event has an honest extent in
 * the lanes; the chainer only reads onsets, so they do not affect detection.
 *
 * `peak` is reported on the trace's own normalised scale rather than in raw
 * units, so that it means the same thing as the threshold detector's `peak`
 * everywhere downstream.
 */
export function prominenceBursts(x, t, p = DEFAULT_PARAMS) {
  const dt = (t && t.length > 1) ? (t[1] - t[0]) : 0.2;
  const fps = dt > 0 ? 1 / dt : 5;
  const w = p.gaussOn && p.gaussSigma > 0
    ? smoothingSamples(p.gaussSigma, p.sigmaUnit || 'relative', { n: x.length, fps })
    : 0;
  let y = w > 0 ? gaussianFilter1d(x, w) : Float64Array.from(x);
  if (p.alsOn) {
    y = removeDrift(y, { lam: p.alsLam, p: p.alsP, iters: p.alsIters });
  }
  const prom = prominenceForSensitivity(y, p.sensitivity, p.noiseEst);
  const { peaks } = findPeaks(y, { prominence: prom });
  if (!peaks.length) {
    // Still carries the prepared trace, so a row with no peaks can be shown as
    // the detector saw it rather than not at all.
    const none = [];
    none.prepared = y; none.promThreshold = prom;
    return none;
  }
  const nb = peakBoundaries(y, peaks);
  const nrm = normaliseTrace(x);
  /*
   * Measured on the SAME trace the peaks were found on. Measuring on a
   * differently preprocessed copy would report an amplitude for a maximum that
   * is not a maximum there, and the two would drift apart silently.
   */
  const mets = peakMetrics(y, peaks, t, { baselineMode: p.baselineMode });
  const out = [];
  for (let i = 0; i < peaks.length; i++) {
    const b = nb[i];
    const on = t[Math.min(b.on, t.length - 1)];
    const off = t[Math.min(Math.max(b.off, b.peak), t.length - 1)];
    out.push({
      on, off: off > on ? off : on + (t[1] - t[0] || 0.2),
      peak: nrm.y[b.peak], peakT: t[b.peak],
      peakIndex: b.peak, prominence: prom,
      metrics: mets[i],
    });
  }
  /*
   * The prepared trace and the threshold that was applied to it, carried on
   * the returned list.
   *
   * The weak-peak rescue has to ask "is there a maximum here that just missed
   * the cut", and it must ask it of the SAME smoothed, drift-removed trace the
   * detector used — re-deriving it elsewhere would mean comparing against a
   * threshold computed from a slightly different signal, and the rescue would
   * sometimes contradict the detection it is meant to extend. Attached to the
   * array rather than returned separately so every existing caller is
   * untouched.
   */
  out.prepared = y;
  out.promThreshold = prom;
  return out;
}

/** Least-squares fit of ys on xs, with the R² that says whether it means much. */
export function linFit(xs, ys) {
  const n = xs.length;
  if (n < 2) return { slope: 0, r2: 0 };
  let sx = 0, sy = 0;
  for (let i = 0; i < n; i++) { sx += xs[i]; sy += ys[i]; }
  const mx = sx / n, my = sy / n;
  let sxy = 0, sxx = 0, syy = 0;
  for (let i = 0; i < n; i++) {
    const dx = xs[i] - mx, dy = ys[i] - my;
    sxy += dx * dy; sxx += dx * dx; syy += dy * dy;
  }
  const slope = sxx > 0 ? sxy / sxx : 0;
  const r2 = (sxx > 0 && syy > 0) ? (sxy * sxy) / (sxx * syy) : 0;
  return { slope, r2 };
}

function linSlope(xs, ys) {
  const n = xs.length;
  if (n < 2) return 0;
  let sx = 0, sy = 0, sxx = 0, sxy = 0;
  for (let i = 0; i < n; i++) { sx += xs[i]; sy += ys[i]; sxx += xs[i] * xs[i]; sxy += xs[i] * ys[i]; }
  const den = n * sxx - sx * sx;
  return den === 0 ? 0 : (n * sxy - sx * sy) / den;
}

/**
 * Chain bursts into propagation events.
 *
 * @param {Array<Array<{on,off,peak}>>} per  bursts per segment, anterior first
 * @param {number} nSeg
 */
export function chainEvents(per, nSeg, p = DEFAULT_PARAMS) {
  // flatten, keep (seg, burst index)
  const all = [];
  per.forEach((bs, s) => bs.forEach((b, bi) => all.push({ s, bi, ...b })));
  all.sort((a, b) => a.on - b.on);
  const used = new Set();
  const key = (s, bi) => `${s}:${bi}`;
  const events = [];

  for (const seed of all) {
    if (used.has(key(seed.s, seed.bi))) continue;
    // grow in both directions, taking whichever neighbour follows in time
    const chain = [seed];
    used.add(key(seed.s, seed.bi));
    for (const dir of [-1, +1]) {
      let cur = seed;
      for (let s = seed.s + dir; s >= 0 && s < nSeg; s += dir) {
        const cands = (per[s] || []).map((b, bi) => ({ s, bi, ...b }))
          .filter((b) => !used.has(key(s, b.bi)) && b.on > cur.on - 0.3 && b.on - cur.on <= p.maxLag);
        if (!cands.length) break;
        cands.sort((a, b) => Math.abs(a.on - cur.on) - Math.abs(b.on - cur.on));
        const nxt = cands[0];
        chain.push(nxt); used.add(key(nxt.s, nxt.bi));
        cur = nxt;
      }
    }
    chain.sort((a, b) => a.on - b.on);
    events.push(chain);
  }
  events.sort((a, b) => a[0].on - b[0].on);
  return events;
}

/**
 * Classify chains. `anteriorZone` / `posteriorZone` are segment index arrays.
 * Direction comes from the slope of onset time against segment index, so it is
 * measured rather than inferred from where the chain happens to start.
 */
export function classifyEvents(events, { nSeg, anteriorZone, posteriorZone, p = DEFAULT_PARAMS }) {
  const out = [];
  for (const chain of events) {
    const segs = chain.map((b) => b.s);
    const span = new Set(segs).size;
    const slope = linSlope(segs, chain.map((b) => b.on));   // s per segment index
    const start = chain[0].s, end = chain[chain.length - 1].s;
    const reachesAnt = segs.some((s) => anteriorZone.includes(s));
    const reachesPost = segs.some((s) => posteriorZone.includes(s));
    // index increases posteriorly, so a negative slope travels anteriad
    const anteriad = slope < 0 || (slope === 0 && end < start);
    let type;
    if (span >= p.minSpan && reachesAnt && reachesPost) {
      type = anteriad ? 'forward' : 'backward';
    } else if (anteriad || posteriorZone.includes(start)) {
      type = 'posterior burst';
    } else {
      type = 'anterior burst';
    }
    out.push({
      type, t0: chain[0].on, t1: chain[chain.length - 1].off,
      span, start, end, slope,
      segs: [...new Set(segs)].sort((a, b) => a - b),
      // The member bursts are kept, not just the segment list: the chain-based
      // asymmetry measure needs to know WHEN each segment fired, not only that
      // it took part.
      members: chain.map((b) => ({ s: b.s, on: b.on, off: b.off, peak: b.peak })),
    });
  }
  return out;
}

/** Bilateral asymmetry events from a normalised L−R difference trace. */
export function detectAsymmetry(diff, t, p = DEFAULT_PARAMS) {
  const out = [];
  let state = 0, lastT = -1e9;
  const low = p.asymThr * 0.4;
  for (let i = 0; i < diff.length; i++) {
    const v = diff[i], tt = t[i];
    if (state === 0) {
      if (v > p.asymThr && tt - lastT > p.asymRefrac) {
        out.push({ type: 'asymmetry', t0: tt, t1: tt, side: 'R', span: 0 }); state = 1; lastT = tt;
      } else if (v < -p.asymThr && tt - lastT > p.asymRefrac) {
        out.push({ type: 'asymmetry', t0: tt, t1: tt, side: 'L', span: 0 }); state = -1; lastT = tt;
      }
    } else if (Math.abs(v) < low) state = 0;      // must re-enter the dead band
  }
  return out;
}

/**
 * Normalise a LEFT/RIGHT pair of traces on ONE shared scale.
 *
 * This is the whole reason the chain-based measure can see an amplitude
 * difference at all. normaliseTrace() scales each trace to its own 5–95 range,
 * which is right when traces are being compared for timing and wrong when they
 * are being compared for size: a hemisegment that barely moved and one that
 * plateaued both come out spanning 0–1, and a systematic left/right difference
 * is normalised away into nothing. Here the range is taken over both sides
 * together, so 0.4 on the left and 1.0 on the right stay 0.4 and 1.0.
 *
 * It also makes "one side missing" meaningful: a side too weak to cross onFrac
 * on the shared scale is genuinely weak, not merely rescaled.
 */
export function pairedNormalise(xL, xR) {
  const both = new Float64Array(xL.length + xR.length);
  both.set(xL, 0); both.set(xR, xL.length);
  const lo = evPercentile(both, 5), hi = evPercentile(both, 95);
  const d = hi - lo;
  const scale = (x) => {
    const o = new Float64Array(x.length);
    if (!(d > 0)) return o;
    for (let i = 0; i < x.length; i++) o[i] = (x[i] - lo) / d;
    return o;
  };
  return { L: scale(xL), R: scale(xR), range: d };
}

/** First index whose time is >= tt, for windowing by time. */
function tIndex(t, tt) {
  let lo = 0, hi = t.length - 1;
  if (tt <= t[0]) return 0;
  if (tt >= t[hi]) return hi;
  while (lo < hi) { const m = (lo + hi) >> 1; if (t[m] < tt) lo = m + 1; else hi = m; }
  return lo;
}

/**
 * Peak and onset of one side inside a time window, on the shared scale.
 * Onset is the first crossing of onFrac, which is null when it never crosses.
 */
function windowStats(y, t, tA, tB, onFrac) {
  const i0 = tIndex(t, tA), i1 = tIndex(t, tB);
  let peak = -Infinity, onset = null;
  for (let i = i0; i <= i1 && i < y.length; i++) {
    if (y[i] > peak) peak = y[i];
    if (onset === null && y[i] >= onFrac) onset = t[i];
  }
  return { peak: peak === -Infinity ? 0 : peak, onset, present: onset !== null };
}

/**
 * CHAIN-BASED bilateral asymmetry.
 *
 * The other asymmetry measure on this page is a point process read off the
 * left−right difference of one anterior segment pair, independently of whether
 * anything was happening. This one is the opposite: it starts from a detected
 * chain — a propagation or a burst — and asks whether THAT event was
 * symmetric. Four independent tests, any of which can fire:
 *
 *   unilateral  a segment of the chain crossed threshold on one side only
 *   lag         both sides fired but their onsets differ by > asymLag
 *   amplitude   both fired but peaks differ by > asymAmp of the larger
 *   extent      the sides reach segment counts differing by >= asymExtent
 *
 * Every test is recorded separately, with its magnitude and the side it
 * favours, so an event carries WHY it was asymmetric rather than a bare flag.
 * Because it is a property of an event rather than a coincidence between two
 * event streams, there is no chance correction here and none is needed — the
 * co-occurrence question that the point measure has to answer statistically
 * does not arise.
 *
 * @param events  classified chain events, carrying `members`
 * @param ML, MR  RAW left and right traces, per segment (not normalised)
 * @returns a summary; also writes `.asym` onto each event
 */
/**
 * Which segments the asymmetry tests may use.
 *
 * `maxSeg` names the most POSTERIOR segment still included; everything
 * anterior of it is in. Ordering is along the body axis (segPosition), not the
 * order the columns happened to arrive in, so T2 is anterior of A1 whether or
 * not the recording contains a thorax.
 *
 * An unknown or empty name means no restriction, which is the only safe way to
 * fail: dropping every segment instead would turn the whole recording
 * symmetric, and that looks exactly like a result.
 */
export function asymSegFilter(segNames, maxSeg) {
  const names = (segNames || []).map((x) => String(x).toLowerCase());
  const want = String(maxSeg || '').toLowerCase().trim();
  if (!want || !names.includes(want)) {
    return { on: false, nameOk: () => true, idxOk: () => true, included: names, label: null };
  }
  const cut = segPosition(want);
  const nameOk = (nm) => segPosition(String(nm).toLowerCase()) <= cut;
  const included = names.filter(nameOk);
  const up = (x) => String(x).toUpperCase();
  return {
    on: true,
    nameOk,
    idxOk: (i) => (names[i] === undefined ? false : nameOk(names[i])),
    included,
    label: included.length > 1
      ? `${up(included[0])}\u2013${up(included[included.length - 1])}`
      : up(included[0] || want),
  };
}

export function chainAsymmetry(events, ML, MR, t, p = DEFAULT_PARAMS,
  allow = () => true) {
  const nSeg = Math.min(ML.length, MR.length);
  const pair = [];
  for (let s = 0; s < nSeg; s++) pair.push(pairedNormalise(ML[s], MR[s]));

  const w = p.asymWindow;
  // Falls back to onFrac for any caller predating the split, so an external
  // script that never knew about asymOnFrac keeps its old numbers.
  const onF = Number.isFinite(p.asymOnFrac) ? p.asymOnFrac : p.onFrac;
  const perSegment = Array.from({ length: nSeg }, () => 0);
  const reasonCounts = Object.fromEntries(ASYM_REASONS.map((r) => [r, 0]));
  const sideOf = (v) => (v > 0 ? 'L' : 'R');       // positive favours LEFT
  let nAsym = 0;

  for (const e of events) {
    const members = e.members || [];
    let nMissing = 0, missL = 0, missR = 0;
    let maxLag = 0, maxAmp = 0;
    const segs = [];

    for (const m of members) {
      if (m.s >= nSeg || !allow(m.s)) continue;
      const { L, R } = pair[m.s];
      const a = windowStats(L, t, m.on - w, m.off + w, onF);
      const b = windowStats(R, t, m.on - w, m.off + w, onF);
      if (a.present !== b.present) {
        nMissing++; if (a.present) missL++; else missR++;
        segs.push(m.s);
        continue;
      }
      if (!a.present && !b.present) continue;      // neither crossed the shared scale
      const lag = b.onset - a.onset;               // positive: right is later, left leads
      if (Math.abs(lag) > Math.abs(maxLag)) maxLag = lag;
      const den = Math.max(a.peak, b.peak);
      const amp = den > 0 ? (a.peak - b.peak) / den : 0;
      if (Math.abs(amp) > Math.abs(maxAmp)) maxAmp = amp;
      if (Math.abs(lag) > p.asymLag || Math.abs(amp) > p.asymAmp) segs.push(m.s);
    }

    // Extent: how far each side reaches during the event, over ALL segments —
    // including segments the chain itself never claimed, which is the point.
    let extL = 0, extR = 0;
    for (let s = 0; s < nSeg; s++) {
      if (!allow(s)) continue;
      const { L, R } = pair[s];
      if (windowStats(L, t, e.t0 - w, e.t1 + w, onF).present) extL++;
      if (windowStats(R, t, e.t0 - w, e.t1 + w, onF).present) extR++;
    }
    const extentDiff = extL - extR;

    const reasons = [];
    if (nMissing > 0) reasons.push('unilateral');
    if (Math.abs(maxLag) > p.asymLag) reasons.push('lag');
    if (Math.abs(maxAmp) > p.asymAmp) reasons.push('amplitude');
    if (Math.abs(extentDiff) >= p.asymExtent) reasons.push('extent');

    // One side per reason, and an overall side only when they agree. Reporting
    // a single winner from reasons measured in seconds, fractions and segment
    // counts would mean comparing quantities that have no common scale.
    const sides = [];
    if (nMissing > 0) sides.push(missL > missR ? 'L' : (missR > missL ? 'R' : 'mixed'));
    if (Math.abs(maxLag) > p.asymLag) sides.push(sideOf(-maxLag));  // left leads if lag > 0
    if (Math.abs(maxAmp) > p.asymAmp) sides.push(sideOf(maxAmp));
    if (Math.abs(extentDiff) >= p.asymExtent) sides.push(sideOf(extentDiff));
    const uniq = [...new Set(sides)];
    const side = uniq.length === 1 ? uniq[0] : (uniq.length ? 'mixed' : null);

    e.asym = {
      any: reasons.length > 0, reasons, side,
      nMissing, missingSide: nMissing ? (missL > missR ? 'L' : (missR > missL ? 'R' : 'mixed')) : null,
      maxLag, maxAmp, extL, extR, extentDiff,
      segs: [...new Set(segs)].sort((a, b) => a - b),
    };

    if (reasons.length) {
      nAsym++;
      for (const r of reasons) reasonCounts[r]++;
      for (const s of e.asym.segs) perSegment[s]++;
      // An extent difference belongs to the event, not to a segment, so it
      // contributes no per-segment entry of its own. Without this an event
      // whose only fault was reach would leave the profile untouched and the
      // profile would not add up to the event count.
      if (!e.asym.segs.length) {
        for (const s of (e.segs || [])) if (s < nSeg && allow(s)) perSegment[s]++;
      }
    }
  }

  return { n: events.length, nAsym, reasonCounts, perSegment, nSeg };
}

/**
 * Cross-tabulate chain-based asymmetry by event class.
 *
 * Kept separate from chainAsymmetry so the same annotations can be tabulated
 * under either classification scheme — the five-class and the ten-class views
 * label the same chains differently, and re-measuring for each would invite
 * the two tables to disagree.
 */
export function asymReasonTable(events, types) {
  const byClass = {};
  for (const ty of types) {
    byClass[ty] = { n: 0, any: 0, ...Object.fromEntries(ASYM_REASONS.map((r) => [r, 0])) };
  }
  const reasonCounts = Object.fromEntries(ASYM_REASONS.map((r) => [r, 0]));
  const combos = {};
  let n = 0, nAsym = 0, sideL = 0, sideR = 0, sideMixed = 0;
  for (const e of events) {
    if (!e.asym) continue;                 // point-process asymmetry events
    n++;
    const c = byClass[e.type] || (byClass[e.type] = {
      n: 0, any: 0, ...Object.fromEntries(ASYM_REASONS.map((r) => [r, 0])) });
    c.n++;
    if (!e.asym.any) continue;
    nAsym++; c.any++;
    for (const r of e.asym.reasons) { c[r]++; reasonCounts[r]++; }
    // Which combinations actually occur, because the four tests are not
    // independent — a unilateral segment usually drags extent with it.
    const k = e.asym.reasons.join(' + ');
    combos[k] = (combos[k] || 0) + 1;
    if (e.asym.side === 'L') sideL++;
    else if (e.asym.side === 'R') sideR++;
    else sideMixed++;
  }
  return { byClass, reasonCounts, combos, n, nAsym, sideL, sideR, sideMixed };
}

/**
 * Mark each chain event with whether an asymmetry event co-occurs with it.
 *
 * This is the whole reason for detecting both: a wave and a left-right
 * imbalance are not alternatives, and the interesting quantity is what
 * fraction of each kind of event carries one. Adds `asym` (boolean) and
 * `asymSide` ('L', 'R', or 'both') to every chain event, and returns the
 * cross-tabulation by class.
 */
/**
 * What fraction of events would carry an asymmetry BY CHANCE alone.
 *
 * Without this the cross-tabulation is unreadable: at one asymmetry every few
 * seconds, almost every event overlaps one whatever the circuit is doing, and
 * "93% of anterior bursts were asymmetric" says more about the asymmetry rate
 * than about anterior bursts. The asymmetry times are circularly shifted by a
 * random offset — which preserves their number and their interval structure
 * but destroys any alignment to the chain — and the tagging is redone.
 */
export function asymmetryChance(chainEvs, asymEvs, types, p = DEFAULT_PARAMS,
  { reps = 25, seed = 12345 } = {}) {
  const out = {};
  for (const t of types) out[t] = 0;
  if (!asymEvs.length || !chainEvs.length) return out;
  const t0 = Math.min(...asymEvs.map((e) => e.t0), ...chainEvs.map((e) => e.t0));
  const t1 = Math.max(...asymEvs.map((e) => e.t0), ...chainEvs.map((e) => e.t1 ?? e.t0));
  const span = Math.max(t1 - t0, 1e-9);
  let s = seed >>> 0;
  const rnd = () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 4294967296; };
  const tally = {};
  for (const t of types) tally[t] = { with: 0, n: 0 };
  for (let r = 0; r < reps; r++) {
    const off = rnd() * span;
    const shifted = asymEvs.map((e) => ({ ...e, t0: t0 + (((e.t0 - t0) + off) % span) }))
      .sort((a, b) => a.t0 - b.t0);
    const copy = chainEvs.map((e) => ({ ...e }));
    const c = tagAsymmetry(copy, shifted, types, p);
    for (const t of types) { tally[t].with += c[t].with; tally[t].n += c[t].with + c[t].without; }
  }
  for (const t of types) out[t] = tally[t].n > 0 ? tally[t].with / tally[t].n : NaN;
  return out;
}

export function tagAsymmetry(chainEvs, asymEvs, types, p = DEFAULT_PARAMS) {
  const w = p.asymWindow ?? 0;
  const cross = {};
  for (const t of types) cross[t] = { with: 0, without: 0, L: 0, R: 0 };
  for (const e of chainEvs) {
    const lo = e.t0 - w, hi = (e.t1 ?? e.t0) + w;
    const hits = asymEvs.filter((x) => x.t0 >= lo && x.t0 <= hi);
    // `coAsym`, not `asym`: this is CO-OCCURRENCE with a separately detected
    // point event, which is a different claim from the chain-based `asym`
    // written by chainAsymmetry. They were both called `asym` at first and one
    // silently overwrote the other.
    e.coAsym = hits.length > 0;
    const sides = new Set(hits.map((x) => x.side));
    e.coAsymSide = sides.size === 0 ? null : (sides.size > 1 ? 'both' : [...sides][0]);
    e.coAsymN = hits.length;
    const c = cross[e.type];
    if (!c) continue;
    if (e.coAsym) {
      c.with++;
      if (e.coAsymSide === 'L' || e.coAsymSide === 'both') c.L++;
      if (e.coAsymSide === 'R' || e.coAsymSide === 'both') c.R++;
    } else c.without++;
  }
  return cross;
}

/**
 * Full analysis of one (segment x time) matrix.
 * @param {object} inp
 *   t        Float64Array of seconds
 *   M        array of per-segment traces, ANTERIOR FIRST
 *   segNames array of labels, same order
 *   Mright   optional, the other side, for asymmetry
 */
export function analyseMatrix({
  t, M, segNames, Mright = null, params = {},
  /*
   * The two sides as LEFT and RIGHT, which is not the same thing as M and
   * Mright: the caller may have swapped them to classify from the right, or
   * put their mean in M. The chain-based asymmetry measure names sides in its
   * output, so it has to be given the real ones rather than "the detection
   * side and the other one".
   */
  trueL = null, trueR = null,
  // 'point' — the anterior-pair point process only (the original measure)
  // 'chain' — the within-chain measure only
  // 'both'  — both, which is the default because they answer different
  //           questions and neither subsumes the other
  asymMode = 'both',
} = {}) {
  const p = { ...DEFAULT_PARAMS, ...params };
  const nSeg = M.length;
  const norm = M.map((x) => normaliseTrace(x));
  const silent = norm.map((n) => n.range < p.minRange);
  /*
   * Detection. The prominence branch runs on the RAW trace, not the normalised
   * one: the lab's rule takes its threshold from the trace's own standard
   * deviation, and normalising first would change what that means. It is
   * scale-invariant, so mean-normalised and raw data give the same peaks.
   * `minRange` still gates, so a flat row stays silent either way.
   */
  const per = p.detector === 'prominence'
    ? M.map((x, i) => (silent[i] ? [] : prominenceBursts(x, t, p)))
    : norm.map((n, i) => (silent[i] ? [] : detectBursts(n.y, t, p)));

  // Zones are taken from the segments that actually carry signal. Defining
  // them as the first/last third of ALL segments breaks as soon as the matrix
  // includes rows that never participate — an abdominal wave would then never
  // reach a "anterior zone" sitting in the thorax, and every wave would be
  // misread as abortive.
  const live = [];
  for (let i = 0; i < nSeg; i++) if (!silent[i]) live.push(i);
  const pool = live.length >= 3 ? live : Array.from({ length: nSeg }, (_, i) => i);
  const third = Math.max(1, Math.round(pool.length / 3));
  const anteriorZone = pool.slice(0, third);
  const posteriorZone = pool.slice(-third);

  /*
   * The network-builder path replaces chaining AND classification in one go,
   * because its components are a different object from a chain — bilateral,
   * built on peak time — and there is nothing sensible to hand to the onset
   * classifier afterwards. It returns early with its own event lists.
   */
  if (p.chainer === 'network') {
    return networkAnalysis({ t, M, Mright, segNames, per, silent, p, trueL, trueR });
  }

  const effMin = Math.max(3, Math.min(p.minSpan, Math.round(pool.length * 0.6)));
  const chains = chainEvents(per, nSeg, p);
  let evs = classifyEvents(chains, { nSeg, anteriorZone, posteriorZone, p: { ...p, minSpan: effMin } });

  // ---- chain-based asymmetry, annotated onto the chain events themselves ----
  // Run BEFORE the point events are mixed in, so `evs` is still one entry per
  // chain in chain order and the annotations can be copied across to the fine
  // classification by index.
  let chainAsym = null;
  const segFilter = asymSegFilter(segNames, p.asymSegMax);
  const LR = [trueL || M, trueR || Mright];
  if (Mright && LR[0] && LR[1] && (asymMode === 'chain' || asymMode === 'both')) {
    chainAsym = chainAsymmetry(evs, LR[0], LR[1], t, p, segFilter.idxOk);
  }
  const asymByChain = evs.map((e) => e.asym || null);

  let asymSegName = null;
  if (Mright && (asymMode === 'point' || asymMode === 'both')) {
    const nr = Mright.map((x) => normaliseTrace(x));
    // difference of the most anterior pair that is live on both sides
    let idx = 0;
    for (let i = 0; i < nSeg; i++) {
      if (!segFilter.idxOk(i)) continue;
      if (norm[i].range >= p.minRange && nr[i] && nr[i].range >= p.minRange) { idx = i; break; }
    }
    asymSegName = segNames ? segNames[idx] : String(idx);
    const d = new Float64Array(t.length);
    for (let i = 0; i < t.length; i++) d[i] = nr[idx].y[i] - norm[idx].y[i];
    evs = evs.concat(detectAsymmetry(d, t, p));
    evs.sort((a, b) => a.t0 - b.t0);
  }

  const durMin = (t[t.length - 1] - t[0]) / 60;
  const counts = {};
  for (const k of EVENT_TYPES) counts[k] = 0;
  for (const e of evs) counts[e.type] = (counts[e.type] || 0) + 1;
  const rates = {};
  for (const k of EVENT_TYPES) rates[k] = durMin > 0 ? counts[k] / durMin : NaN;

  // Both schemes, from the same chains, so switching view never re-detects.
  // The asymmetry events are appended with their own type so the fine scheme
  // reports every measurement the coarse one does.
  const fineChains = classifyComposition(chains, { anteriorZone, posteriorZone, nSeg, p });
  // Same chains in the same order, so the asymmetry annotation carries over by
  // index. Re-measuring per scheme would let the two views disagree about an
  // event that is, by construction, the same event.
  fineChains.forEach((e, i) => { if (asymByChain[i]) e.asym = asymByChain[i]; });
  const fine = fineChains
    .concat(evs.filter((e) => e.type === 'asymmetry')
      .map((e) => ({ ...e, key: 'asymmetry', type: COMPOSITION_KEYS.asymmetry })))
    .sort((a, b) => a.t0 - b.t0);
  const composition = compositionCounts(fine);

  // Largest peak-to-peak excursion anywhere in the matrix, in the trace's own
  // units. Reported rather than `range` (a 5th-95th percentile spread) because
  // a cell that is flat most of the time has a percentile spread near zero
  // even when it does deflect, which is useless for telling a reader how big
  // the signal they are classifying actually is.
  // Per-event asymmetry, for both schemes, plus the cross-tabulation.
  const asymEvs = evs.filter((e) => e.type === 'asymmetry');
  const chainOnly = evs.filter((e) => e.type !== 'asymmetry');
  const fineChain = fine.filter((e) => e.type !== COMPOSITION_KEYS.asymmetry);
  const coarseT = EVENT_TYPES.filter((t) => t !== 'asymmetry');
  const fineT = COMPOSITION_TYPES.filter((t) => t !== COMPOSITION_KEYS.asymmetry);
  const asymCross = {
    coarse: tagAsymmetry(chainOnly, asymEvs, coarseT, p),
    fine: tagAsymmetry(fineChain, asymEvs, fineT, p),
  };
  const asymChance = {
    coarse: asymmetryChance(chainOnly, asymEvs, coarseT, p),
    fine: asymmetryChance(fineChain, asymEvs, fineT, p),
  };
  const asymSides = { L: 0, R: 0 };
  for (const e of asymEvs) asymSides[e.side] = (asymSides[e.side] || 0) + 1;

  let maxRange = 0;
  for (const x of M) {
    let lo = Infinity, hi = -Infinity;
    for (let i = 0; i < x.length; i++) { if (x[i] < lo) lo = x[i]; if (x[i] > hi) hi = x[i]; }
    if (hi - lo > maxRange) maxRange = hi - lo;
  }

  const asymReasons = chainAsym ? {
    coarse: asymReasonTable(chainOnly, coarseT),
    fine: asymReasonTable(fineChain, fineT),
  } : null;

  return { events: evs, fineEvents: fine, counts, rates, durMin, bursts: per,
    silent, segNames, nSeg, maxRange, params: p, composition,
    asymEvents: asymEvs, asymCross, asymChance, asymSides, asymSeg: asymSegName,
    asymCount: asymEvs.length, asymMode, chainAsym, asymReasons,
    asymRange: segFilter.on ? segFilter.label : null };
}

/**
 * The network-builder analysis: peaks -> graph -> components -> classes.
 *
 * Everything downstream on the Events tab (composition, transitions, lanes,
 * asymmetry) is driven off `events` and `fineEvents`, so producing those two
 * lists in the usual shape is all that is needed to make the lab's own
 * classification drive the whole tab. The ten class names are identical to the
 * page's ten, which is not a coincidence — the page's scheme was built from
 * this one — so no translation layer is needed beyond a name map.
 */
function networkAnalysis({ t, M, Mright, segNames, per, silent, p, trueL, trueR }) {
  const L = trueL || M, R = trueR || Mright;
  /*
   * Silence is judged per side, from that side's OWN trace.
   *
   * The shared `silent` flags come from the detection-side matrix, which is
   * whichever side (or mean) the Side control selects. Using them here gated
   * BOTH sides on one of them: a hemisegment flat on the left but active on
   * the right would have had its right-hand peaks thrown away, and the Side
   * control — which is otherwise inert for this grouping, since the graph is
   * built from both sides — would have quietly changed the peak set.
   *
   * Latent on recordings where every row is well above `minRange`, which is
   * most calcium data, and not latent at all on a preparation with one dead
   * hemisegment.
   */
  const sideBursts = (rows) => rows.map((x) => (normaliseTrace(x).range < p.minRange ? []
    : (p.detector === 'prominence' ? prominenceBursts(x, t, p)
      : detectBursts(normaliseTrace(x).y, t, p))));
  const bl = sideBursts(L);
  const br = R ? sideBursts(R) : null;

  // The graph wants a peak TABLE, which is also what the lab's Excel export
  // is, so the same code path serves an imported peaks file later.
  const peaks = [];
  const push = (bs, side) => bs.forEach((row, i) => row.forEach((b) => {
    const seg = (segNames && segNames[i] ? segNames[i] : `a${i + 1}`).toLowerCase();
    peaks.push({ peak_time: b.peakT ?? b.on, intensity: b.peak,
      signal_name: `Mean(${seg}${side})`, frame_index: b.peakIndex ?? 0, side,
      metrics: b.metrics || null });
  }));
  push(bl, 'l');
  if (br) push(br, 'r');
  /*
   * Row order matters, and not only cosmetically.
   *
   * The link builder is greedy with ties broken by position in the table, and
   * the duplicate cleanup walks components in insertion order, so two tables
   * holding exactly the same peaks in a different order can produce a
   * different number of components. Measured on one recording: grouping by
   * side then segment gave 88 multi-node components where grouping by signal
   * name gave 91, with the same 654 peaks either way.
   *
   * The table is therefore sorted the way the lab's Excel export is written —
   * by signal name, then by time — so that running this on traces and running
   * it on an exported peaks file give the same answer, and so that the answer
   * does not depend on the column order of the source CSV.
   */
  peaks.sort((a, b) => (a.signal_name < b.signal_name ? -1
    : a.signal_name > b.signal_name ? 1 : a.peak_time - b.peak_time));

  const net = buildActivityNetwork(peaks, { propTol: p.propTol, symTol: p.symTol });
  const comps = classifyComponents(net, { burstDuration: p.burstDuration });

  const segIdx = new Map((segNames || []).map((s, i) => [s.toLowerCase(), i]));
  const segFilter = asymSegFilter(segNames, p.asymSegMax);
  /*
   * A component whose peaks all land on one frame has t0 === t1. The lanes
   * treat a zero-duration event as a POINT and draw it as a dot, which is the
   * asymmetry point-process convention and says the wrong thing here: a
   * component is never a point process, and a one-frame component really does
   * last one frame. Giving it the frame interval keeps it a block.
   */
  const dt = (t[1] - t[0]) || 0.2;

  /*
   * WEAK-PEAK RESCUE.
   *
   * Detection decides WHERE to look; it should not also decide whether the
   * other side counts. Where a component holds a peak in a segment on one side
   * and nothing on the other, this looks at the other side's own prepared
   * trace for a local maximum within `symTol` of that peak, and accepts it if
   * its prominence reaches `asymRescue` of the threshold the detector applied.
   *
   * Measured on the detector's own trace and against the detector's own
   * threshold, so "0.6" means exactly "six tenths of the bar this recording's
   * peaks had to clear" and not a quantity invented here.
   *
   * Off at asymRescue >= 1, which is the default: a rescue changes what counts
   * as an asymmetric event, and that is not something to do to a result
   * without the person asking for it.
   */
  const rescueOn = Number.isFinite(p.asymRescue) && p.asymRescue < 1 && p.asymRescue > 0;
  const rescued = new Map();            // `${compId}|${seg}|${side}` -> {t, intensity}
  if (rescueOn && R) {
    /*
     * How far to look for the missing side's maximum.
     *
     * NOT symTol alone. symTol is how close two DETECTED peaks must be to be
     * linked, and tying the rescue to it makes the rescue inert at tight
     * settings — on this data a 0.25 s window reached five of the twenty-five
     * recoverable segments, so the control would have looked broken. asymLag
     * is the right bound: it is the distance at which this measure already
     * agrees two sides can be the same event and merely lagged, so a maximum
     * inside it is a candidate partner by the page's own definition. The
     * wider of the two, so raising either widens the search.
     */
    const win = Math.max(p.symTol || 0, p.asymLag || 0, dt);
    const cache = new Map();
    // Local maxima and prominences per trace, computed once and reused: a
    // recording has far more unpaired segments than traces.
    const maximaFor = (si, side) => {
      const key = `${si}|${side}`;
      if (cache.has(key)) return cache.get(key);
      const list = side === 'l' ? bl[si] : (br ? br[si] : null);
      const y = list && list.prepared;
      let v = null;
      if (y) {
        const cand = localMaxima1d(y);
        const { prominences } = peakProminences(y, cand, null);
        v = { y, cand, prominences, thr: list.promThreshold || Infinity };
      }
      cache.set(key, v);
      return v;
    };
    for (const c of comps) {
      if (c.cls === 'single_node') continue;
      const have = new Map();           // seg -> {l?: node, r?: node}
      for (const id of c.nodes) {
        const n = net.nodes.get(id);
        if (!n) continue;
        const k = String(n.seg).toLowerCase();
        if (!have.has(k)) have.set(k, {});
        const cur = have.get(k)[n.side];
        if (!cur || n.t < cur.t) have.get(k)[n.side] = n;
      }
      for (const [sg, pv] of have) {
        if (pv.l && pv.r) continue;
        if (!segFilter.nameOk(sg)) continue;
        const si = segIdx.get(sg);
        if (si === undefined) continue;
        const want = pv.l ? 'r' : 'l';
        const src = maximaFor(si, want);
        if (!src) continue;
        const anchor = (pv.l || pv.r).t;
        let bestP = -1, bestI = -1;
        for (let j = 0; j < src.cand.length; j++) {
          const tt = t[src.cand[j]];
          if (!Number.isFinite(tt) || Math.abs(tt - anchor) > win) continue;
          if (src.prominences[j] > bestP) { bestP = src.prominences[j]; bestI = src.cand[j]; }
        }
        // Below the detector's bar (or it would already be a node) but at or
        // above the rescue fraction of it.
        if (bestI < 0 || !(bestP >= p.asymRescue * src.thr)) continue;
        rescued.set(`${c.id}|${sg}|${want}`,
          { t: t[bestI], intensity: src.y[bestI], prominence: bestP, thr: src.thr });
      }
    }
  }

  const mk = (c) => {
    const segs = c.segs.map((s) => segIdx.get(s)).filter((v) => v !== undefined)
      .sort((a, b) => a - b);
    return {
      t0: c.t0, t1: c.t1 > c.t0 ? c.t1 : c.t0 + dt, span: c.segs.length,
      start: segs[0], end: segs[segs.length - 1], segs,
      slope: NaN, comp: c.id, route: `${c.start}→${c.end}`,
      direction: c.direction, prop: c.prop, conc: c.conc, sides: c.sides,
      asym: R ? componentAsymmetry(c, net.nodes, p, segFilter.nameOk, rescued) : null,
    };
  };
  /*
   * Single-node components are dropped, as the lab's own export drops them.
   *
   * A component of one peak is one segment on one side: it supports no
   * direction, no extent and no comparison between sides. Carrying them
   * through would put a large block of unclassifiable events into the
   * composition, and — worse — every one of them would count as a unilateral
   * asymmetry by definition, which on this recording turned a 93% asymmetry
   * rate into an artefact of counting isolated peaks. They are reported as a
   * count in the network panel instead.
   */
  // Single-segment components are kept out for the same reason isolated peaks
  // are: they carry no extent or direction, and a bilateral pair in one
  // segment is asymmetric or not on its own terms, which would swamp a rate
  // meant to describe propagating events.
  const SINGLE = new Set(['single_node', 'single_segment']);
  const multi = comps.filter((c) => !SINGLE.has(c.cls));
  const events = multi.map((c) => ({ ...mk(c), type: FLOW_TO_COARSE[c.cls] || 'anterior burst' }));
  const fine = multi.map((c) => ({ ...mk(c), key: c.cls,
    type: FLOW_TO_COMPOSITION[c.cls] || 'Unclassified' }));
  events.sort((a, b) => a.t0 - b.t0); fine.sort((a, b) => a.t0 - b.t0);

  const durMin = (t[t.length - 1] - t[0]) / 60;
  const counts = {};
  for (const k of EVENT_TYPES) counts[k] = 0;
  for (const e of events) counts[e.type] = (counts[e.type] || 0) + 1;
  const rates = {};
  for (const k of EVENT_TYPES) rates[k] = durMin > 0 ? counts[k] / durMin : NaN;

  const coarseT = EVENT_TYPES.filter((x) => x !== 'asymmetry');
  const fineT = COMPOSITION_TYPES.filter((x) => x !== COMPOSITION_KEYS.asymmetry);
  const perSegment = new Array(M.length).fill(0);
  let nAsym = 0;
  for (const e of events) {
    if (!e.asym || !e.asym.any) continue;
    nAsym++;
    for (const s of e.asym.segs) { const i = segIdx.get(s); if (i !== undefined) perSegment[i]++; }
  }
  const chainAsym = R ? { n: events.length, nAsym, perSegment, nSeg: M.length,
    reasonCounts: ASYM_REASONS.reduce((o, r) => {
      o[r] = events.filter((e) => e.asym && e.asym.reasons.includes(r)).length; return o;
    }, {}) } : null;

  let maxRange = 0;
  for (const x of M) {
    let lo = Infinity, hi = -Infinity;
    for (let i = 0; i < x.length; i++) { if (x[i] < lo) lo = x[i]; if (x[i] > hi) hi = x[i]; }
    if (hi - lo > maxRange) maxRange = hi - lo;
  }

  return {
    events, fineEvents: fine, counts, rates, durMin, bursts: per, silent, segNames,
    // Per side, so the trace plot can mark each side's own detected maxima.
    // `bursts` above is the detection-side list kept for the existing span
    // marks; these two are what the graph was actually built from.
    burstsL: bl, burstsR: br,
    /*
     * The graph itself, flattened for drawing.
     *
     * Only what a figure needs — where each node sits and what joins it to the
     * next — not the Maps the builder works in: the trace figure should not be
     * able to mutate the structure the classification was derived from, and a
     * plain array is what the vector exporter can replay.
     *
     * `symmetry` edges exist in BOTH directions in the builder, because a
     * weak-component walk needs them to. Here one of each pair is dropped, so
     * a drawing does not stack two lines on the same path and show it twice as
     * dark as a propagation edge beside it.
     */
    graph: {
      nodes: [...net.nodes.values()].map((n) => ({
        id: n.id, seg: n.seg, side: n.side, t: n.t,
      })),
      edges: [...net.edges.values()]
        .filter((e) => e.type !== 'symmetry' || String(e.u) < String(e.v))
        .map((e) => ({ u: e.u, v: e.v, type: e.type, dt: e.dt })),
    },
    nSeg: M.length, maxRange, params: p, composition: compositionCounts(fine),
    asymEvents: [], asymCross: null, asymChance: null, asymSides: { L: 0, R: 0 },
    asymSeg: null, asymCount: 0, asymMode: 'chain', chainAsym,
    asymRange: segFilter.on ? segFilter.label : null,
    asymReasons: chainAsym ? {
      coarse: asymReasonTable(events, coarseT), fine: asymReasonTable(fine, fineT),
    } : null,
    /*
     * One row per detected peak, carrying both its measurement and the
     * component it ended up in. This is what lets a metric be compared
     * BETWEEN classes: without it a peak and its class live in different data
     * structures and can only be rejoined by matching times, which is exactly
     * the kind of re-derivation that goes quietly wrong when two peaks in one
     * segment land on the same frame.
     *
     * Peaks that formed no multi-node component keep cls 'singleton'. They are
     * real peaks and excluding them silently would misstate "all other
     * activity"; naming them lets the caller decide.
     */
    peakTags: (() => {
      const owner = new Map();
      for (const c of comps) {
        const cls = SINGLE.has(c.cls) ? 'singleton'
          : (FLOW_TO_COMPOSITION[c.cls] || 'Unclassified');
        for (const id of c.nodes) owner.set(id, { comp: c.id, cls, flow: c.cls });
      }
      const rows = [];
      for (const n of net.nodes.values()) {
        const o = owner.get(n.id) || { comp: null, cls: 'singleton', flow: 'single_node' };
        rows.push({
          seg: n.seg, side: n.side, t: n.t, frame: n.frame,
          intensity: n.intensity, comp: o.comp, cls: o.cls, flow: o.flow,
          m: n.metrics || null,
        });
      }
      return rows;
    })(),
    network: {
      nodes: net.nodes.size, components: comps.length,
      singleNode: comps.filter((c) => c.cls === 'single_node').length,
      // Reported separately so the counts table can show what was set aside.
      singleSegment: comps.filter((c) => c.cls === 'single_segment').length,
      byClass: comps.reduce((o, c) => { o[c.cls] = (o[c.cls] || 0) + 1; return o; }, {}),
      comps,
    },
  };
}

/** Transition matrix over the ordered event sequence. */
export function transitionMatrix(events, types = EVENT_TYPES) {
  const n = types.length;
  const idx = new Map(types.map((t, i) => [t, i]));
  const M = Array.from({ length: n }, () => new Array(n).fill(0));
  let total = 0;
  for (let i = 0; i + 1 < events.length; i++) {
    const a = idx.get(events[i].type), b = idx.get(events[i + 1].type);
    if (a === undefined || b === undefined) continue;
    M[a][b]++; total++;
  }
  const P = M.map((row) => {
    const s = row.reduce((x, y) => x + y, 0);
    return row.map((v) => (s ? v / s : 0));
  });
  return { counts: M, probs: P, total, types };
}

// ----------------------------------------------------------------- CSV in
/**
 * Tolerant CSV reader. Accepts, in order of preference:
 *   wide, this page's own export:  time_s, CELL_SEG_SIDE, ...
 *   wide, plain:                   time, A1, A2, ...
 *   long:                          time_s, segment, value  (+ optional side)
 * Comment lines beginning with # are skipped.
 */
/**
 * Rolling-baseline dF/F0.
 *
 * A raw GCaMP intensity trace bleaches — these recordings lose between 5% and
 * 37.5% of their baseline over the run — so a single F0 taken over the whole
 * trace makes early bursts look large and late ones look small, and a detector
 * with one threshold then finds bursts only at the start. The baseline is
 * therefore tracked locally: F0(i) is a low percentile of a window centred on
 * i, which follows the bleaching without following the bursts, as long as the
 * window is several cycles long.
 */
export function rollingDFF(x, { winSamples = 300, pct = 10 } = {}) {
  const n = x.length, half = Math.max(1, Math.round(winSamples / 2));
  // The baseline is evaluated on a coarse grid and interpolated rather than
  // sorted afresh at every sample. Bleaching is smooth on the scale of the
  // window, so the grid loses nothing, and a per-sample sort is ~10x the work
  // for six 3000-frame recordings — enough to stall the page on import.
  const stride = Math.max(1, Math.round(half / 5));
  const gi = [], gv = [];
  const buf = new Float64Array(Math.min(n, half * 2 + 1));
  for (let i = 0; i < n; i += stride) {
    const a = Math.max(0, i - half), b = Math.min(n, i + half + 1), m = b - a;
    for (let j = 0; j < m; j++) buf[j] = x[a + j];
    gi.push(i); gv.push(evPercentile(buf.subarray(0, m), pct));
  }
  if (gi[gi.length - 1] !== n - 1) {
    const a = Math.max(0, n - 1 - half), m = n - a;
    for (let j = 0; j < m; j++) buf[j] = x[a + j];
    gi.push(n - 1); gv.push(evPercentile(buf.subarray(0, m), pct));
  }
  const out = new Float64Array(n);
  let k = 0;
  for (let i = 0; i < n; i++) {
    while (k + 1 < gi.length - 1 && gi[k + 1] < i) k++;
    const i0 = gi[k], i1 = gi[k + 1] ?? i0;
    const f = i1 > i0 ? (i - i0) / (i1 - i0) : 0;
    const f0 = gv[k] + (( gv[k + 1] ?? gv[k]) - gv[k]) * Math.max(0, Math.min(1, f));
    out[i] = (x[i] - f0) / Math.max(Math.abs(f0), 1e-9);
  }
  return out;
}

/** Fractional loss of baseline from the first tenth of the trace to the last. */
export function bleachFraction(x) {
  const k = Math.max(1, Math.round(x.length / 10));
  const a = evPercentile(x.subarray(0, k), 20);
  const b = evPercentile(x.subarray(x.length - k), 20);
  return a > 0 ? (a - b) / a : NaN;
}

/**
 * `fps` supplies a time base for files that carry no time column — the ImageJ
 * multi-ROI exports are one row per frame and nothing else. `dff` converts raw
 * intensity to a bleaching-corrected dF/F0 on the way in.
 */
export function parseCSV(text, { preferCell = null, fps = null, dff = false,
  dffWindowS = 60, dffPct = 10, dffPercent = false } = {}) {
  const lines = text.split(/\r?\n/).filter((l) => l.trim() && !l.trim().startsWith('#'));
  if (!lines.length) throw new Error('no data rows');
  const head = lines[0].split(',').map((s) => s.trim());
  const rows = lines.slice(1).map((l) => l.split(','));

  let tIdx = head.findIndex((h) => /^(time_s|time|t|sec|seconds|frame)$/i.test(h));
  const isFrameCol = tIdx >= 0 && /^frame$/i.test(head[tIdx]);
  let t;
  if (tIdx < 0) {
    if (!fps || !(fps > 0)) {
      throw new Error('no time column — give a frame rate, or add a column named time_s');
    }
    t = Float64Array.from(rows, (_, i) => i / fps);
  } else if (isFrameCol && fps > 0) {
    t = Float64Array.from(rows, (r) => Number(r[tIdx]) / fps);
  } else {
    t = Float64Array.from(rows.map((r) => Number(r[tIdx])));
  }
  if (tIdx < 0) tIdx = -1;

  const segCol = head.findIndex((h) => /^(segment|seg|neuromere|roi)$/i.test(h));
  const valCol = head.findIndex((h) => /^(value|dff|signal|intensity|f)$/i.test(h));
  const sideCol = head.findIndex((h) => /^(side|hemisphere|lr)$/i.test(h));

  // ---- long format ----
  if (segCol >= 0 && valCol >= 0) {
    const times = [...new Set(rows.map((r) => Number(r[tIdx])))].sort((a, b) => a - b);
    const tIndex = new Map(times.map((v, i) => [v, i]));
    const bySeg = new Map();
    for (const r of rows) {
      const side = sideCol >= 0 ? r[sideCol].trim() : 'L';
      const k = `${r[segCol].trim()}|${side}`;
      if (!bySeg.has(k)) bySeg.set(k, new Float64Array(times.length));
      bySeg.get(k)[tIndex.get(Number(r[tIdx]))] = Number(r[valCol]);
    }
    return buildSides([...bySeg.keys()].map((k) => ({ key: k, data: bySeg.get(k) })),
      Float64Array.from(times), preferCell);
  }

  // ---- wide ----
  const cols = head.map((h, i) => ({ h, i })).filter((c) => c.i !== tIdx);
  const dtS = t.length > 1 ? (t[t.length - 1] - t[0]) / (t.length - 1) : 1;
  const win = Math.max(9, Math.round(dffWindowS / Math.max(dtS, 1e-9)));
  const series = cols.map((c) => {
    const raw = Float64Array.from(rows.map((r) => Number(r[c.i])));
    return {
      key: c.h,
      /*
       * Scaled to PERCENT at the point of conversion, not on the way to a
       * label.
       *
       * Everything downstream — detection, metrics, tables, exports — then
       * carries one unit, and a number read off the figure is the number in
       * the CSV. Converting for display only would leave an amplitude of 0.4
       * in a table under an axis reading 40%, which is the kind of mismatch
       * that survives into a manuscript.
       *
       * Detection is unaffected: the prominence threshold is a multiple of
       * the trace's own SD, so it scales with the data. `minRange` is the one
       * absolute threshold, and the UI rescales it alongside this.
       */
      data: dff
        ? (dffPercent
          ? rollingDFF(raw, { winSamples: win, pct: dffPct }).map((v) => v * 100)
          : rollingDFF(raw, { winSamples: win, pct: dffPct }))
        : raw,
      raw,
      bleach: bleachFraction(raw),
    };
  });
  const out = buildSides(series, t, preferCell);
  out.dff = !!dff;
  out.dffPercent = !!(dff && dffPercent);
  out.bleach = series.map((s) => s.bleach).filter(Number.isFinite);
  return out;
}

/** Split named series into anterior-first left/right matrices. */
function buildSides(series, t, preferCell) {
  const SEG_RE = /(T[123]|A[1-8])/i;
  const ORDER = ['T1', 'T2', 'T3', 'A1', 'A2', 'A3', 'A4', 'A5', 'A6', 'A7', 'A8'];
  const parsed = series.map((s) => {
    const m = s.key.match(SEG_RE);
    const seg = m ? m[1].toUpperCase() : s.key.trim().toUpperCase();
    // `MNL_A4_R` and ImageJ's `Mean(a8r)` both have to resolve: the first has R
    // delimited, the second has it glued to the segment label.
    const side = (/(^|[_|\s])R(\b|$)/i.test(s.key)
      || (m && new RegExp(`${m[1]}\\s*r\\b`, 'i').test(s.key.replace(/[)\]]/g, ' ')))) ? 'R' : 'L';
    const cellM = s.key.match(/^([A-Za-z0-9]+)[_|]/);
    if (cellM && /^mean$/i.test(cellM[1])) cellM[1] = null;
    return { ...s, seg, side, cell: cellM ? cellM[1] : null };
  });
  const cells = [...new Set(parsed.map((p) => p.cell).filter(Boolean))];
  let use = parsed;
  if (cells.length > 1) {
    const pick = (preferCell && cells.includes(preferCell)) ? preferCell
      : (cells.includes('MNL') ? 'MNL' : (cells.includes('EB') ? 'EB' : cells[0]));
    use = parsed.filter((p) => p.cell === pick);
  }
  const sortSeg = (a, b) => {
    const ia = ORDER.indexOf(a), ib = ORDER.indexOf(b);
    if (ia >= 0 && ib >= 0) return ia - ib;
    return String(a).localeCompare(String(b), undefined, { numeric: true });
  };
  const L = use.filter((p) => p.side === 'L');
  const R = use.filter((p) => p.side === 'R');
  const segNames = [...new Set(L.length ? L.map((p) => p.seg) : use.map((p) => p.seg))].sort(sortSeg);
  const pick = (list) => segNames.map((sg) => (list.find((p) => p.seg === sg) || {}).data)
    .filter(Boolean);
  const M = pick(L.length ? L : use);
  const Mright = R.length === M.length ? pick(R) : null;
  if (!M.length) throw new Error('no segment columns recognised (expected names containing T1–T3 or A1–A8)');
  return { t, M, Mright, segNames, cells };
}

/** Pull a (segment x time) matrix out of a model run. */
export function matrixFromModel(model, res, cell, SEGMENTS) {
  const segs = model.segs.filter((s) => model.has(cell, s, 0));
  const M = segs.map((s) => model.trace(cell, s, 0, res));
  const hasR = segs.every((s) => model.has(cell, s, 1));
  const Mright = hasR ? segs.map((s) => model.trace(cell, s, 1, res)) : null;
  return { t: res.t, M, Mright, segNames: segs.map((s) => SEGMENTS[s]) };
}

/** Event list as CSV. */
export function eventsToCSV(evs, meta = '') {
  const head = 'index,type,t_start_s,t_end_s,duration_s,segments_spanned,'
    + 'first_segment,last_segment,slope_s_per_segment,side,'
    // The chain-based asymmetry travels with the event rather than being left
    // in a figure, so a reader can re-derive every table on the tab.
    + 'asym,asym_reasons,asym_side,asym_unilateral_segments,asym_max_lag_s,'
    + 'asym_peak_diff,asym_extent_L,asym_extent_R,asym_segments\n';
  const body = evs.map((e, i) => {
    const a = e.asym || null;
    return [i, e.type, e.t0.toFixed(3), (e.t1 ?? e.t0).toFixed(3),
      ((e.t1 ?? e.t0) - e.t0).toFixed(3), e.span ?? '',
      e.start ?? '', e.end ?? '',
      Number.isFinite(e.slope) ? e.slope.toFixed(4) : '', e.side || '',
      a ? (a.any ? 1 : 0) : '',
      a ? a.reasons.join('|') : '',
      a ? (a.side || '') : '',
      a ? a.nMissing : '',
      a ? a.maxLag.toFixed(3) : '',
      a ? a.maxAmp.toFixed(3) : '',
      a ? a.extL : '', a ? a.extR : '',
      a ? a.segs.join('|') : ''].join(',');
  }).join('\n');
  return (meta ? meta + '\n' : '') + head + body + '\n';
}

/* ------------------------------------------------------------------ *
 * Composition scheme — a finer taxonomy than EVENT_TYPES, run on the
 * same detected chains.
 *
 * It separates two things the coarse scheme merges. A partial event can
 * propagate or not, and that is a different claim about the circuit than
 * where it happened: a posterior group bursting together is not the same
 * observation as a wave that got three segments and died. So every event
 * is placed on two axes — does it travel (and which way), and how much of
 * the chain did it occupy — plus a null class for single-segment events,
 * which support no direction claim at all.
 *
 * Colour follows DIRECTION and texture follows EXTENT, rather than ten
 * separate hues: ten categorical hues cannot be told apart reliably, and
 * direction is the thing worth reading at a glance.
 * ------------------------------------------------------------------ */

export const COMPOSITION_TYPES = [
  'Forward propagation', 'Posterior propagation (forward)', 'Anterior propagation (forward)',
  'Backward propagation', 'Posterior propagation (backward)', 'Anterior propagation (backward)',
  'Full burst', 'Posterior burst', 'Anterior burst', 'Unclassified', 'Asymmetry',
];

/**
 * Asymmetry is measured differently from the other ten: it comes from the
 * left-right difference of one segment pair, not from a chain, and it can
 * co-occur with a wave. A percentage that includes it is therefore not a
 * partition of mutually exclusive outcomes, which the composition figure says
 * where it is shown. It is included because leaving it out hides a real
 * measurement; the class filter can drop it again.
 */
export const NON_EXCLUSIVE_TYPES = ['Asymmetry'];

/** Internal key -> display label, in display order. */
export const COMPOSITION_KEYS = {
  fwd_full: 'Forward propagation',
  fwd_post: 'Posterior propagation (forward)',
  fwd_ant: 'Anterior propagation (forward)',
  bwd_full: 'Backward propagation',
  bwd_post: 'Posterior propagation (backward)',
  bwd_ant: 'Anterior propagation (backward)',
  burst_full: 'Full burst',
  burst_post: 'Posterior burst',
  burst_ant: 'Anterior burst',
  unclassified: 'Unclassified',
  asymmetry: 'Asymmetry',
};

/**
 * Flat fills, no texture, one hue per class — the lab's own ten, matching the
 * figure legend exactly so this page and existing figures can be put side by
 * side. The values live in CSS variables (see style.css) rather than here, so
 * the dark theme can lift the four that are invisible on a dark background
 * without the module knowing about themes.
 *
 * This replaced a family scheme in which hue carried direction and lightness
 * carried extent. That scheme was more systematic and is the better one to
 * design from scratch, but it made the three forward classes read as one thing
 * at a glance and disagreed with figures already in circulation, which costs
 * more than the systematicity is worth.
 */
export const COMPOSITION_COLOUR = {
  'Forward propagation': '--evc-fwd-full',
  'Posterior propagation (forward)': '--evc-fwd-post',
  'Anterior propagation (forward)': '--evc-fwd-ant',
  'Backward propagation': '--evc-bwd-full',
  'Posterior propagation (backward)': '--evc-bwd-post',
  'Anterior propagation (backward)': '--evc-bwd-ant',
  'Full burst': '--evc-syn-full',
  'Posterior burst': '--evc-syn-post',
  'Anterior burst': '--evc-syn-ant',
  Unclassified: '--evc-none',
  // Its own hue, outside the three direction families: asymmetry is a
  // different KIND of measurement, not a third direction. It shared the
  // synchronous violet at first, which made it indistinguishable from
  // 'Posterior burst' in the stack.
  Asymmetry: '--evc-asym',
};

/** The two schemes, as one list so every consumer can be driven by a key. */
export const SCHEMES = {
  coarse: { key: 'coarse', label: '5 classes — waves, bursts, asymmetry',
    types: EVENT_TYPES, colours: EVENT_COLOUR },
  fine: { key: 'fine', label: '10 classes — direction × extent',
    types: COMPOSITION_TYPES, colours: COMPOSITION_COLOUR },
};

export const COMPOSITION_PARAMS = {
  propSlope: 0.10,   // s per segment — below this an event is synchronous, not travelling
  propR2: 0.50,      // onset must actually line up with segment index to count as propagation
};

/**
 * Label one set of chains under the composition scheme.
 * `chains` are the raw output of chainEvents, so the two schemes always
 * describe the same detected events and cannot drift apart.
 */
export function classifyComposition(chains, {
  anteriorZone, posteriorZone, nSeg, p = DEFAULT_PARAMS, c = COMPOSITION_PARAMS,
} = {}) {
  const out = [];
  for (const chain of chains) {
    const segs = chain.map((b) => b.s);
    const uniq = [...new Set(segs)].sort((a, b) => a - b);
    const t0 = chain[0].on, t1 = chain[chain.length - 1].off;
    if (uniq.length < 2) {
      out.push({ key: 'unclassified', type: COMPOSITION_KEYS.unclassified,
        t0, t1, span: uniq.length, slope: NaN, r2: NaN, segs: uniq });
      continue;
    }
    const { slope, r2 } = linFit(segs, chain.map((b) => b.on));
    const propagating = Math.abs(slope) >= c.propSlope && r2 >= c.propR2;
    const anteriad = slope < 0;                       // index increases posteriorly
    const reachesAnt = uniq.some((s) => anteriorZone.includes(s));
    const reachesPost = uniq.some((s) => posteriorZone.includes(s));
    const full = uniq.length >= p.minSpan && reachesAnt && reachesPost;

    let key;
    if (full) {
      key = propagating ? (anteriad ? 'fwd_full' : 'bwd_full') : 'burst_full';
    } else {
      const mid = (nSeg - 1) / 2;
      const centre = uniq.reduce((a, b) => a + b, 0) / uniq.length;
      const where = centre <= mid ? 'ant' : 'post';
      key = propagating ? `${anteriad ? 'fwd' : 'bwd'}_${where}` : `burst_${where}`;
    }
    out.push({ key, type: COMPOSITION_KEYS[key], t0, t1, span: uniq.length, slope, r2, segs: uniq });
  }
  return out;
}

/** Counts and percentages per composition class. */
export function compositionCounts(labelled) {
  const counts = {};
  for (const t of COMPOSITION_TYPES) counts[t] = 0;
  for (const e of labelled) counts[e.type] = (counts[e.type] || 0) + 1;
  const n = labelled.length;
  const pct = {};
  for (const t of COMPOSITION_TYPES) pct[t] = n > 0 ? (100 * counts[t]) / n : 0;
  return { counts, pct, n };
}

/** Counts by class for any event list and type list — scheme-agnostic. */
export function countsByType(events, types) {
  const counts = {};
  for (const t of types) counts[t] = 0;
  let n = 0;
  for (const e of events) {
    if (!(e.type in counts)) continue;
    counts[e.type]++; n++;
  }
  const pct = {};
  for (const t of types) pct[t] = n > 0 ? (100 * counts[t]) / n : 0;
  return { counts, pct, n };
}

/**
 * Transition matrix pooled over several recordings.
 *
 * Summed per recording rather than concatenated, so the last event of one prep
 * never appears to be followed by the first event of the next — that boundary
 * transition is an artefact of file order and nothing else.
 */
export function transitionMatrixPooled(sequences, types) {
  const n = types.length;
  const M = Array.from({ length: n }, () => new Array(n).fill(0));
  let total = 0;
  for (const seq of sequences) {
    const one = transitionMatrix(seq, types);
    for (let i = 0; i < n; i++) for (let j = 0; j < n; j++) M[i][j] += one.counts[i][j];
    total += one.total;
  }
  const P = M.map((row) => {
    const s = row.reduce((x, y) => x + y, 0);
    return row.map((v) => (s ? v / s : 0));
  });
  return { counts: M, probs: P, total, types };
}
