/**
 * numeric.mjs — the two order statistics the pipeline needs.
 *
 * Both are lifted unchanged from the larger tool this analysis was extracted
 * from, where they lived among the model's readout code. They are here, in a
 * file of their own, so that the analysis pipeline depends on nothing from
 * that model: prominence -> peakmetrics -> netbuilder -> events now stands
 * alone, which is what makes this repository publishable on its own terms.
 *
 * percentile matches numpy's default linear interpolation, because the
 * thresholds built on it (the 10th percentile of a trace for F0, the 2nd for
 * the amplitude baseline) have to agree with the laboratory's Python to the
 * last digit. Taking the nearest rank instead would shift every amplitude by
 * a fraction of a per cent, which is small, invisible, and exactly the kind
 * of difference that makes two pipelines impossible to reconcile later.
 */

/** numpy-compatible linear-interpolation percentile. */
export function percentile(x, q) {
  const a = Float64Array.from(x).sort();
  if (a.length === 0) return NaN;
  const pos = (q / 100) * (a.length - 1);
  const lo = Math.floor(pos), hi = Math.ceil(pos);
  if (lo === hi) return a[lo];
  return a[lo] + (a[hi] - a[lo]) * (pos - lo);
}

export function median(x) { return percentile(x, 50); }
