/**
 * selftest.mjs — the checks that have to pass before this is published.
 *
 *   node tools/selftest.mjs
 *
 * Three groups:
 *
 *   numeric   the conventions that have to agree with the laboratory's
 *             Python to the digit, stated as the formula rather than as a
 *             remembered number, so a change to either side is visible here
 *             before it is visible in a result.
 *   doc       every function the Documentation quotes exists, is sliced
 *             cleanly, and the slice contains the function's own source. The
 *             page repeats this check at run time; failing it here keeps a
 *             mismatch out of a build rather than reporting it to a reader.
 *   pipeline  a synthetic recording end to end, against recorded counts.
 *             The data is generated here from a fixed seed, so the repository
 *             carries no recordings and the test is still reproducible.
 */
import { percentile, median } from '../src/numeric.mjs';
import { gaussianFilter1d, std, madSigma, prominenceForSensitivity } from '../src/prominence.mjs';
import { smoothingSamples } from '../src/peakmetrics.mjs';
import { parseCSV, analyseMatrix, DEFAULT_PARAMS, prominenceBursts } from '../src/events.mjs';
import { SOURCE_SYMBOLS, sliceSymbol } from '../src/docsource.mjs';

let failed = 0;
const ok = (name, cond, detail = '') => {
  if (!cond) { failed++; console.log(`  FAIL  ${name}${detail ? '  — ' + detail : ''}`); }
  else console.log(`  ok    ${name}`);
};
const near = (name, a, b, tol = 1e-12) => ok(name, Math.abs(a - b) <= tol,
  `${a} vs ${b} (tol ${tol})`);

// ---------------------------------------------------------------- numeric
console.log('\nnumeric conventions');
// numpy: np.percentile([1,2,3,4], 10) -> 1.3
near('percentile interpolates as numpy does', percentile([1, 2, 3, 4], 10), 1.3, 1e-12);
near('median of an even-length run', median([1, 2, 3, 4]), 2.5);

/*
 * sigma_points = (sigma_value / 1000) * data_length, from the laboratory's
 * apply_gaussian_filter. The value entered is a thousandth of the recording,
 * not a count of frames, so the same setting smooths a long recording more
 * than a short one — the single most surprising convention in the pipeline
 * and the one most likely to be "corrected" by someone reading the code.
 */
near('relative sigma is a thousandth of the recording',
  smoothingSamples(0.2, 'relative', { n: 1575, fps: 5 }), 0.315, 1e-9);
near('frames unit is taken literally',
  smoothingSamples(3, 'frames', { n: 1575, fps: 5 }), 3, 1e-9);
near('seconds unit converts by the frame rate',
  smoothingSamples(2, 'seconds', { n: 1575, fps: 5 }), 10, 1e-9);

/*
 * prominence = np.std(data) * (sensitivity / 20), from find_peaks_with_
 * sensitivity. Sensitivity 10 is half a standard deviation; 6 is 0.30 of one.
 */
{
  const y = Float64Array.from({ length: 400 }, (_, i) => Math.sin(i / 7) * 3 + Math.cos(i / 3));
  const s = std(y);
  near('sensitivity 10 gives 0.50 sigma', prominenceForSensitivity(y, 10) / s, 0.5, 1e-12);
  near('sensitivity 6 gives 0.30 sigma', prominenceForSensitivity(y, 6) / s, 0.3, 1e-12);
  /*
   * On pure Gaussian noise the robust estimate agrees with the SD; on a trace
   * carrying events it does not, and that difference is the whole reason for
   * offering it. Both halves are asserted, because an implementation that
   * failed either would still look plausible in a figure.
   */
  let sd = 12345;
  const nrnd = () => {
    sd = (sd * 1103515245 + 12345) & 0x7fffffff;
    const u = (sd / 0x7fffffff) || 1e-9;
    sd = (sd * 1103515245 + 12345) & 0x7fffffff;
    return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * (sd / 0x7fffffff));
  };
  const noise = Float64Array.from({ length: 20000 }, nrnd);
  ok('MAD sigma equals SD on Gaussian noise (within 3%)',
    Math.abs(madSigma(noise) - std(noise)) / std(noise) < 0.03,
    `${madSigma(noise)} vs ${std(noise)}`);
  const spiky = Float64Array.from(noise);
  for (let i = 0; i < spiky.length; i += 97) spiky[i] += 30;
  ok('and is far less inflated than SD by events',
    madSigma(spiky) / madSigma(noise) < std(spiky) / std(noise),
    `MAD x${(madSigma(spiky) / madSigma(noise)).toFixed(2)}, `
    + `SD x${(std(spiky) / std(noise)).toFixed(2)}`);
}

{
  const d = new Float64Array(101);
  d[50] = 1;
  const g = gaussianFilter1d(d, 2);
  let sum = 0; for (const v of g) sum += v;
  near('the smoothing kernel conserves area', sum, 1, 1e-6);
  ok('the smoothing kernel is centred', g[50] === Math.max(...g));
}

// -------------------------------------------------------------------- doc
console.log('\ndocumented source');
{
  const mods = {
    'events.mjs': await import('../src/events.mjs'),
    'prominence.mjs': await import('../src/prominence.mjs'),
    'peakmetrics.mjs': await import('../src/peakmetrics.mjs'),
    'netbuilder.mjs': await import('../src/netbuilder.mjs'),
    'ui.mjs': null,          // not importable headlessly; sliced only
  };
  const norm = (s) => String(s).replace(/\s+/g, ' ').trim();
  let checked = 0, sliced = 0;
  for (const [file, name] of SOURCE_SYMBOLS) {
    let code;
    try { code = sliceSymbol(file, name); } catch (e) {
      failed++; console.log(`  FAIL  ${name} — ${e.message}`); continue;
    }
    sliced++;
    const mod = mods[file];
    const fn = mod && mod[name];
    if (typeof fn !== 'function') continue;    // not exported: slice-only
    checked++;
    if (!norm(code).includes(norm(fn.toString()))) {
      failed++;
      console.log(`  FAIL  ${name} — the slice does not contain the function's source`);
    }
  }
  ok(`all ${SOURCE_SYMBOLS.length} documented symbols slice cleanly`, sliced === SOURCE_SYMBOLS.length);
  ok(`${checked} of them match their live function source`, checked > 0);
}

// --------------------------------------------------------------- pipeline
console.log('\npipeline, on a synthetic recording');
{
  /*
   * A recording with a known answer, built here rather than committed.
   *
   * Eight segments, two sides, 5 fps, 300 s, carrying forward waves that
   * travel one segment every 0.4 s and repeat every 12 s, on a decaying
   * baseline with seeded noise. The numbers below are not predictions from
   * theory — they are what this pipeline produced when the test was written,
   * recorded so that a change in any step shows up as a changed count rather
   * than as a differently shaped figure nobody compares.
   */
  const SEGS = ['t2', 't3', 'a1', 'a2', 'a3', 'a4', 'a5', 'a6'];
  const fps = 5, nFrames = 1500;
  let seed = 20261203;
  const rnd = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; };
  const cols = [], names = [];
  for (const s of SEGS) {
    for (const side of ['l', 'r']) {
      names.push(`Mean(${s}${side})`);
      const y = new Float64Array(nFrames);
      const segIdx = SEGS.indexOf(s);
      for (let i = 0; i < nFrames; i++) {
        const t = i / fps;
        y[i] = 100 * Math.exp(-t / 900) + 4 * (rnd() - 0.5);
      }
      for (let w = 0; w * 12 < nFrames / fps; w++) {
        const t0 = w * 12 + segIdx * 0.4 + (side === 'r' ? 0.1 : 0);
        const amp = 20 + segIdx * 6;
        for (let i = 0; i < nFrames; i++) {
          const dt = i / fps - t0;
          if (dt > -1 && dt < 6) y[i] += amp * Math.exp(-((dt) ** 2) / (dt > 0 ? 1.6 : 0.25));
        }
      }
      cols.push(y);
    }
  }
  const rows = [names.join(',')];
  for (let i = 0; i < nFrames; i++) rows.push(cols.map((c) => c[i].toFixed(4)).join(','));

  const rec = parseCSV(rows.join('\n'), { fps, dff: true, dffWindowS: 60, dffPercent: true });
  ok('every ROI column was read', rec.M.length === SEGS.length && rec.Mright.length === SEGS.length);
  ok('segments are ordered anterior to posterior',
    rec.segNames.join(',').toLowerCase() === SEGS.join(','), rec.segNames.join(','));

  /*
   * The page's own pipeline: prominence detection, network grouping.
   *
   * Passed as `params`. It used to go in as `p`, which analyseMatrix does not
   * read, so this ran on DEFAULT_PARAMS — the threshold detector and onset
   * chainer, which the page does not use — and passed while testing none of
   * what a user runs. The ΔF/F₀ window had the same fault (`dffWindow` for
   * `dffWindowS`); 60 s is the value that was in effect.
   *
   * Smoothing in seconds, not 'relative': 0.2 relative is 0.3 of a frame on a
   * 1,500-frame recording, which is no smoothing at all, and the decays then
   * break into secondary peaks (643 where there are 400). 0.4 s is two frames
   * at 5 fps, a smoothing a methods section could state.
   */
  const p = { ...DEFAULT_PARAMS, detector: 'prominence', chainer: 'network',
    sensitivity: 6, gaussOn: true, gaussSigma: 0.4, sigmaUnit: 'seconds',
    alsOn: true, propTol: 1.8, symTol: 0.25, burstDuration: 0.5, minRange: 2 };
  const a = analyseMatrix({ ...rec, params: p, asymMode: 'chain' });

  const counts = { peaks: a.peakTags ? a.peakTags.length : NaN,
    events: a.events.length, components: a.network ? a.network.components : NaN };
  console.log(`  counts: ${JSON.stringify(counts)}`);
  /*
   * The synthetic wave starts at T2 and arrives at A6, so it travels
   * anterior to posterior — which is a BACKWARD wave in the larva, whatever
   * the array index does. Asserting the direction this way round is the
   * point: it is the one place a sign error would be invisible in every
   * figure the page draws.
   */
  const byType = a.events.reduce((m, e) => { m[e.type] = (m[e.type] || 0) + 1; return m; }, {});
  ok('an anterior-to-posterior wave is classified backward',
    a.events.filter((e) => /backward/i.test(e.type || '')).length > a.events.length * 0.5,
    JSON.stringify(byType));
  ok('one event per cycle, give or take one',
    Math.abs(a.events.length - 25) <= 1, `${a.events.length} events`);
  // 25 waves through 8 segments on 2 sides: one peak per trace per wave.
  ok('one peak per trace per wave, within 2%',
    Math.abs(counts.peaks - 25 * 16) <= 8, `${counts.peaks} peaks`);
  ok('it ran the pipeline the page runs',
    !!a.params && a.params.detector === 'prominence' && a.params.chainer === 'network');
  ok('every event spans more than one segment',
    a.events.every((e) => !e.segs || e.segs.length > 1));

  /*
   * The peak inspector draws `prepared` and the metrics from the same call,
   * and the figure is only honest if those belong together: every maximum
   * and baseline it marks has to sit on the line it is drawn against.
   */
  const bs = prominenceBursts(rec.M[0], rec.t, p);
  const y = bs.prepared;
  ok('the detector returns the trace it measured', !!y && y.length === rec.t.length);
  ok('every peak value is read off that trace',
    bs.length > 0 && bs.every((b) => b.metrics && b.metrics.value === y[b.metrics.peakIndex]),
    `${bs.length} peaks`);
  ok('onset and offset are crossings of that trace at 30%',
    bs.filter((b) => b.metrics.riseTime !== null && !b.metrics.truncated).every((b) => {
      const m = b.metrics, thr = m.baseline + 0.3 * m.amplitude;
      return y[m.onIndex] <= thr && y[m.offIndex] <= thr && y[m.onIndex + 1] > thr;
    }));
  const flat = prominenceBursts(new Float64Array(rec.t.length).fill(1), rec.t, p);
  ok('a row with no peaks still carries its trace', flat.length === 0 && !!flat.prepared);
}

console.log(failed ? `\n${failed} FAILED` : '\nALL PASS');
process.exit(failed ? 1 : 0);
