/**
 * netbuilder.mjs — a port of the lab's `network_builder-2`: the activity graph
 * and the component classifier that run on peak tables from the Python peak
 * picker.
 *
 * HOW THIS DIFFERS FROM THE PAGE'S OWN CHAINER
 *
 * The page chains bursts on ONSET time, one side at a time, growing outward
 * from each unclaimed burst. This builds a graph on PEAK time whose components
 * span BOTH sides, because left and right of the same segment are joined by
 * "symmetry" edges. A component is therefore a different object from a chain:
 * it is the whole bilateral event, and its laterality is a property of the
 * component rather than something tested for afterwards.
 *
 * Neither is a better version of the other and both are kept. This one exists
 * so that figures made here can be put beside figures made in Python without a
 * reader having to work out which differences are biology and which are
 * tooling.
 *
 * ORDER MATTERS, EVERYWHERE
 *
 * Several steps are order-dependent: candidate links are applied greedily in
 * sorted order with ties broken by insertion order, components are numbered by
 * the order their first node was inserted, and the duplicate cleanup removes
 * and re-adds nodes, which moves them to the end of that order. Reproducing
 * the numbers means reproducing the order, so node identity and insertion
 * order are tracked explicitly rather than left to a Map's iteration order.
 */

/** Position for ADJACENCY: t1..t3 = 0..2, a1..a8 = 3..10 (builder.py). */
export function segPosition(seg) {
  const m = /^([ta])(\d+)$/i.exec(seg || '');
  if (!m) return Infinity;
  const n = parseInt(m[2], 10);
  return m[1].toLowerCase() === 't' ? n - 1 : n + 2;
}

/** Segment name out of a signal name, e.g. "Mean(a3l)" -> "a3". */
export function segFromSignal(name) {
  const m = /Mean\((.*?)[lr]\)/i.exec(name || '');
  if (m) return m[1].toLowerCase();
  const m2 = /^([ta]\d+)[lr]$/i.exec((name || '').trim());
  return m2 ? m2[1].toLowerCase() : null;
}

/** Side out of a signal name. */
export function sideFromSignal(name) {
  const m = /Mean\(.*?([lr])\)/i.exec(name || '');
  if (m) return m[1].toLowerCase();
  const m2 = /([lr])\s*$/i.exec((name || '').trim());
  return m2 ? m2[1].toLowerCase() : null;
}

const EPS = 1e-6;
/*
 * Slack on the tolerance comparisons.
 *
 * Peak times are multiples of the frame interval, so with a tolerance that is
 * itself a multiple of it — the 0.2 s symmetry window at 5 fps is exactly one
 * frame — a left/right pair one frame apart sits EXACTLY on the boundary, and
 * whether `dt <= tol` holds comes down to the last bit of a double. Measured
 * on one recording: the same 654 peaks give 88, 91 or 92 components depending
 * only on whether the times are written as i/5, read back from Excel, or
 * computed as i*0.2. Without this slack the component count is not a property
 * of the data.
 */
const TOL_EPS = 1e-9;

/**
 * Build the activity graph from a peak table.
 *
 * @param peaks  [{peak_time, intensity, signal_name, frame_index, side}]
 * @returns { nodes, edges, order, components }
 */
export function buildActivityNetwork(peaks, { propTol = 0.5, symTol = 0.5 } = {}) {
  const nodes = peaks.map((p, i) => ({
    id: i,
    t: Number(p.peak_time),
    side: (p.side || sideFromSignal(p.signal_name) || '').toLowerCase(),
    frame: Number(p.frame_index),
    intensity: Number(p.intensity),
    signal: p.signal_name,
    seg: segFromSignal(p.signal_name),
    // Carried through untouched so a measurement can be traced back to the
    // component it belongs to. The graph never reads it.
    metrics: p.metrics || null,
  })).filter((n) => n.seg && (n.side === 'l' || n.side === 'r'));

  // Insertion order, which decides component numbering. Cleanup mutates it.
  let order = nodes.map((n) => n.id);
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const edges = new Map();                    // "u>v" -> {u, v, type, dt}
  const key = (u, v) => `${u}>${v}`;
  const addEdge = (u, v, type, dt) => { edges.set(key(u, v), { u, v, type, dt }); };

  /*
   * Stable sort by peak time. pandas' sort_values is stable, so equal times
   * keep file order, and the nested loops below then visit pairs in that
   * order — which is what breaks ties among concurrent candidates.
   */
  const sorted = nodes.slice().sort((a, b) => (a.t - b.t) || (a.id - b.id));

  // ---- propagation and concurrent links, same side, adjacent segments ----
  const cand = [];
  for (const a of sorted) {
    for (const b of sorted) {
      if (a.id === b.id || a.side !== b.side) continue;
      if (Math.abs(segPosition(a.seg) - segPosition(b.seg)) !== 1) continue;
      const dt = b.t - a.t;
      const df = Math.abs(b.frame - a.frame);
      if (Math.abs(dt) <= EPS) {
        cand.push({ u: a.id, v: b.id, dt: 0, df, type: 'concurrent',
          fwd: segPosition(a.seg) < segPosition(b.seg) });
      } else if (dt > 0 && dt <= propTol + TOL_EPS) {
        cand.push({ u: a.id, v: b.id, dt, df, type: 'propagation',
          fwd: segPosition(a.seg) < segPosition(b.seg) });
      }
    }
  }
  // Stable sort by (|dt|, frame distance), ties keeping the order above.
  cand.forEach((c, i) => { c._i = i; });
  cand.sort((x, y) => (Math.abs(x.dt) - Math.abs(y.dt)) || (x.df - y.df) || (x._i - y._i));

  /*
   * At most one link per direction per node. `fwd` means the target sits
   * further POSTERIOR than the source — it is a bucket for the constraint,
   * not a claim about the direction of travel.
   */
  const fwdLink = new Map(), bwdLink = new Map();
  for (const c of cand) {
    if (c.fwd) {
      if (fwdLink.has(c.u) || bwdLink.has(c.v)) continue;
      fwdLink.set(c.u, c.v); bwdLink.set(c.v, c.u);
    } else {
      if (bwdLink.has(c.u) || fwdLink.has(c.v)) continue;
      bwdLink.set(c.u, c.v); fwdLink.set(c.v, c.u);
    }
    addEdge(c.u, c.v, c.type, c.dt);
  }

  // ---- symmetry links: same segment, opposite sides, bidirectional ----
  const addSymmetry = (list) => {
    for (const a of list) {
      for (const b of list) {
        if (a.id === b.id || a.side === b.side || a.seg !== b.seg) continue;
        const dt = Math.abs(b.t - a.t);
        if (dt <= symTol + TOL_EPS) { addEdge(a.id, b.id, 'symmetry', dt); addEdge(b.id, a.id, 'symmetry', dt); }
      }
    }
  };
  addSymmetry(nodes);

  // ---- duplicate cleanup, to a fixed point ----
  cleanupDuplicates({ byId, order, edges, addEdge, key, propTol, symTol });

  return { nodes: byId, order, edges, components: weakComponents(order, edges) };
}

/**
 * Remove components that hold two peaks of the same (segment, side).
 *
 * The earliest frame is kept; the rest are taken out, the links their removal
 * broke are repaired, and the removed peaks are rebuilt into components of
 * their own. Repeated until a pass finds nothing. Without this, two waves
 * overlapping in time merge into one component and the classifier sees a
 * single event with a contradictory direction.
 */
function cleanupDuplicates(ctx) {
  const { byId, edges, addEdge, propTol, symTol } = ctx;
  const seenComponents = new Set();
  for (let round = 0; round < 50; round++) {
    const comps = weakComponents(ctx.order, edges);
    const toCheck = round === 0 ? comps : comps.filter((c) => {
      const k = c.slice().sort((a, b) => a - b).join(',');
      if (seenComponents.has(k)) return false;
      seenComponents.add(k); return true;
    });
    if (!toCheck.length) break;

    const removed = [];
    for (const comp of toCheck) {
      const groups = new Map();
      for (const id of comp) {
        const n = byId.get(id); if (!n) continue;
        const k = `${n.seg}|${n.side}`;
        if (!groups.has(k)) groups.set(k, []);
        groups.get(k).push(id);
      }
      for (const ids of groups.values()) {
        if (ids.length < 2) continue;
        ids.sort((a, b) => byId.get(a).frame - byId.get(b).frame);
        for (const id of ids.slice(1)) {
          removed.push(id);
          for (const k of [...edges.keys()]) {
            const e = edges.get(k);
            if (e.u === id || e.v === id) edges.delete(k);
          }
          ctx.order = ctx.order.filter((x) => x !== id);
        }
      }
    }
    if (!removed.length) break;

    // repair links broken inside the components we just touched
    for (const comp of toCheck) {
      const live = comp.filter((id) => ctx.order.includes(id));
      for (let i = 0; i < live.length; i++) {
        for (let j = i + 1; j < live.length; j++) {
          const a = byId.get(live[i]), b = byId.get(live[j]);
          if (!a || !b) continue;
          if (a.side === b.side) {
            if (Math.abs(segPosition(a.seg) - segPosition(b.seg)) !== 1) continue;
            const dt = b.t - a.t;
            if (dt >= 0 && dt <= propTol + TOL_EPS && !edges.has(`${a.id}>${b.id}`)) {
              addEdge(a.id, b.id, Math.abs(dt) <= EPS ? 'concurrent' : 'propagation', dt);
            }
          } else if (a.seg === b.seg) {
            const dt = Math.abs(b.t - a.t);
            if (dt <= symTol + TOL_EPS && !edges.has(`${a.id}>${b.id}`) && !edges.has(`${b.id}>${a.id}`)) {
              addEdge(a.id, b.id, 'symmetry', dt); addEdge(b.id, a.id, 'symmetry', dt);
            }
          }
        }
      }
    }

    // rebuild the removed peaks into their own components, appended to the
    // insertion order — which is where networkx puts re-added nodes, and so
    // decides the component numbers from here on
    for (const id of removed) ctx.order.push(id);
    const rem = removed.map((id) => byId.get(id))
      .sort((a, b) => (a.t - b.t) || (a.frame - b.frame));
    const fwdLink = new Map(), bwdLink = new Map();
    const cand = [];
    for (const a of rem) {
      for (const b of rem) {
        if (a.id === b.id || a.side !== b.side) continue;
        if (Math.abs(segPosition(a.seg) - segPosition(b.seg)) !== 1) continue;
        const dt = b.t - a.t;
        if (dt >= 0 && dt <= propTol + TOL_EPS) {
          cand.push({ u: a.id, v: b.id, dt, df: Math.abs(b.frame - a.frame),
            type: Math.abs(dt) <= EPS ? 'concurrent' : 'propagation',
            fwd: segPosition(a.seg) < segPosition(b.seg) });
        }
      }
    }
    cand.forEach((c, i) => { c._i = i; });
    cand.sort((x, y) => (Math.abs(x.dt) - Math.abs(y.dt)) || (x.df - y.df) || (x._i - y._i));
    for (const c of cand) {
      // the rebuild pass only ever applies the forward branch, as in the
      // original — the backward branch is written but never reached there
      if (!c.fwd) continue;
      if (fwdLink.has(c.u) || bwdLink.has(c.v)) continue;
      fwdLink.set(c.u, c.v); bwdLink.set(c.v, c.u);
      addEdge(c.u, c.v, c.type, c.dt);
    }
    for (const a of rem) {
      for (const b of rem) {
        if (a.id === b.id || a.side === b.side || a.seg !== b.seg) continue;
        const dt = Math.abs(b.t - a.t);
        if (dt <= symTol + TOL_EPS) { addEdge(a.id, b.id, 'symmetry', dt); addEdge(b.id, a.id, 'symmetry', dt); }
      }
    }
  }
}

/** Weakly connected components, in insertion order — which numbers them. */
export function weakComponents(order, edges) {
  const adj = new Map();
  for (const id of order) adj.set(id, []);
  for (const e of edges.values()) {
    if (adj.has(e.u) && adj.has(e.v)) { adj.get(e.u).push(e.v); adj.get(e.v).push(e.u); }
  }
  const seen = new Set(), out = [];
  for (const id of order) {
    if (seen.has(id)) continue;
    const stack = [id], comp = [];
    seen.add(id);
    while (stack.length) {
      const n = stack.pop(); comp.push(n);
      for (const m of adj.get(n) || []) if (!seen.has(m)) { seen.add(m); stack.push(m); }
    }
    out.push(comp);
  }
  return out;
}

export const FLOW_CLASSES = [
  'forward', 'backward', 'full_burst',
  'posterior_propagation_forward', 'posterior_propagation_backward', 'posterior_burst',
  'anterior_propagation_forward', 'anterior_propagation_backward', 'anterior_burst',
  'unclassified', 'single_node', 'single_segment',
];

const FWD_STARTS = ['a8', 'a7', 'a6', 'a5'], FWD_ENDS = ['a1', 't3', 't2', 't1'];
const BWD_STARTS = ['t1', 't2', 't3', 'a1'], BWD_ENDS = ['a6', 'a7', 'a8'];

/**
 * Classify every component, after analysis_window.analyze_component_flows_enhanced.
 *
 * The shape of it: a component is "forward" or "backward" only if its extreme
 * segments match a whole-animal pattern AND the propagation edges agree on a
 * direction AND they outnumber the concurrent ones AND it lasts over a second.
 * A component that matches the segment pattern but fails any of the other
 * three is a FULL BURST — that is the rule that makes full_burst mean
 * "whole-animal extent without propagation" rather than "long event".
 * Anything that fails the segment pattern is judged regionally instead,
 * against a4, giving the anterior and posterior classes.
 */
export function classifyComponents(net, { burstDuration = 1.0 } = {}) {
  const { nodes, edges } = net;
  const comps = net.components || weakComponents(net.order, edges);
  const out = [];
  comps.forEach((ids, i) => {
    const compId = i + 1;
    if (ids.length === 1) {
      const n = nodes.get(ids[0]);
      out.push({ id: compId, cls: 'single_node', segs: n ? [n.seg] : [],
        nodes: ids, start: n ? n.seg : null, end: n ? n.seg : null,
        direction: null, duration: 0, fwd: 0, bwd: 0, prop: 0, conc: 0 });
      return;
    }
    const set = new Set(ids);
    const segs = [...new Set(ids.map((id) => nodes.get(id).seg))]
      .sort((a, b) => segPosition(a) - segPosition(b));
    const times = ids.map((id) => nodes.get(id).t);
    const duration = Math.max(...times) - Math.min(...times);
    const sides = [...new Set(ids.map((id) => nodes.get(id).side))].sort();

    /*
     * A component inside ONE segment is not a burst.
     *
     * It used to fall through to the posterior/anterior tests and come out as
     * a burst, because those only ask which half of the animal the segments
     * lie in. On one RP3 recording four of seven "posterior bursts" were two
     * peaks in a single hemisegment pair with no propagation links at all —
     * a count that read as synchronous posterior activity and was nothing of
     * the kind. Spanning no second segment, such a component supports no claim
     * about extent or direction, so it is named for what it is and kept out of
     * the event list, exactly as an isolated peak already was.
     *
     * Only the two sides of one segment can join without a second segment —
     * no edge links two peaks of the same segment on the same side — so a
     * multi-node single-segment component is bilateral by construction.
     */
    if (segs.length === 1) {
      out.push({ id: compId, cls: 'single_segment', segs, nodes: ids,
        start: segs[0], end: segs[0], direction: null, duration,
        fwd: 0, bwd: 0, prop: 0, conc: 0,
        t0: Math.min(...times), t1: Math.max(...times), sides });
      return;
    }

    let fwd = 0, bwd = 0, prop = 0, conc = 0;
    for (const e of edges.values()) {
      if (!set.has(e.u) || !set.has(e.v)) continue;
      if (e.type === 'propagation') prop++;
      else if (e.type === 'concurrent') conc++;
      if (e.type !== 'propagation') continue;
      const pu = segPosition(nodes.get(e.u).seg), pv = segPosition(nodes.get(e.v).seg);
      if (pu > pv) fwd++; else if (pu < pv) bwd++;
    }
    const direction = fwd > bwd ? 'forward' : (bwd > fwd ? 'backward' : 'concurrent');

    const startSeg = segs[segs.length - 1];     // most posterior
    const endSeg = segs[0];                     // most anterior
    const fwdPat = FWD_STARTS.includes(startSeg) && FWD_ENDS.includes(endSeg);
    const bwdPat = BWD_STARTS.includes(endSeg) && BWD_ENDS.includes(startSeg);
    const moreProp = prop > conc;
    const longEnough = duration > burstDuration;

    const a4 = segPosition('a4');
    const posns = segs.map(segPosition);
    const posterior = posns.length > 0 && Math.min(...posns) >= a4;
    const anterior = posns.length > 0 && Math.max(...posns) <= a4;

    let cls = null, routeStart = startSeg, routeEnd = endSeg;
    if (direction === 'forward' && fwdPat) {
      cls = (fwd > bwd && moreProp && longEnough) ? 'forward' : 'full_burst';
    } else if (direction === 'backward' && bwdPat) {
      routeStart = endSeg; routeEnd = startSeg;
      cls = (bwd > fwd && moreProp && longEnough) ? 'backward' : 'full_burst';
    } else if (direction === 'concurrent' && (fwdPat || bwdPat)) {
      cls = 'full_burst';
    } else if ((direction === 'forward' && bwdPat) || (direction === 'backward' && fwdPat)) {
      cls = 'full_burst';
    } else if (posterior) {
      if (direction === 'forward') {
        cls = (fwd > bwd && moreProp && longEnough) ? 'posterior_propagation_forward' : 'posterior_burst';
      } else if (direction === 'backward') {
        cls = (bwd > fwd && moreProp && longEnough) ? 'posterior_propagation_backward' : 'posterior_burst';
      } else cls = 'posterior_burst';
    } else if (anterior) {
      if (direction === 'forward') {
        cls = (fwd > bwd && moreProp && longEnough) ? 'anterior_propagation_forward' : 'anterior_burst';
      } else if (direction === 'backward') {
        cls = (bwd > fwd && moreProp && longEnough) ? 'anterior_propagation_backward' : 'anterior_burst';
      } else cls = 'anterior_burst';
    } else cls = 'unclassified';

    out.push({ id: compId, cls, segs, nodes: ids, start: routeStart, end: routeEnd,
      direction, duration, fwd, bwd, prop, conc,
      t0: Math.min(...times), t1: Math.max(...times), sides });
  });
  return out;
}

/** Her class names in the page's display vocabulary — the same ten classes. */
export const FLOW_TO_COMPOSITION = {
  forward: 'Forward propagation',
  backward: 'Backward propagation',
  anterior_propagation_forward: 'Anterior propagation (forward)',
  anterior_propagation_backward: 'Anterior propagation (backward)',
  posterior_propagation_forward: 'Posterior propagation (forward)',
  posterior_propagation_backward: 'Posterior propagation (backward)',
  full_burst: 'Full burst',
  anterior_burst: 'Anterior burst',
  posterior_burst: 'Posterior burst',
  unclassified: 'Unclassified',
  single_node: 'Single segment (one side)',
  single_segment: 'Single segment (both sides)',
};

/** And in the five-class vocabulary, for the coarse view and the lanes. */
export const FLOW_TO_COARSE = {
  forward: 'forward',
  backward: 'backward',
  anterior_propagation_forward: 'forward',
  anterior_propagation_backward: 'backward',
  posterior_propagation_forward: 'forward',
  posterior_propagation_backward: 'backward',
  full_burst: 'posterior burst',
  posterior_burst: 'posterior burst',
  anterior_burst: 'anterior burst',
  unclassified: 'anterior burst',
  single_node: 'anterior burst',
  single_segment: 'anterior burst',
};

/**
 * Bilateral asymmetry of a component, on the same four criteria the chain
 * measure uses — but computed from the component itself.
 *
 * This is the better place for the measurement, and it is the reason the
 * network builder is worth having beyond parity. A component already contains
 * both sides, paired segment by segment through the symmetry links, so
 * "present on one side only" is read off the membership rather than inferred
 * by going back to the traces and asking whether the other side crossed a
 * threshold. Amplitude uses the peak intensities the detector already
 * measured, so there is no second normalisation to argue about.
 */
export function componentAsymmetry(comp, nodes,
  { asymLag = 0.5, asymAmp = 0.30, asymExtent = 2 } = {}, allow = () => true,
  rescued = null) {
  const L = new Map(), R = new Map();
  for (const id of comp.nodes) {
    const n = nodes.get(id);
    // Segments outside the trusted range leave the test entirely — they are
    // not counted as missing on either side, which would itself be an
    // asymmetry. A component built only from excluded segments therefore has
    // nothing to compare and comes out symmetric.
    if (!allow(n.seg)) continue;
    const m = n.side === 'l' ? L : R;
    // If a side has several peaks in one segment, the earliest is the one the
    // wave arrived with; the later ones belong to whatever follows.
    if (!m.has(n.seg) || n.t < m.get(n.seg).t) m.set(n.seg, n);
  }
  const all = [...new Set([...L.keys(), ...R.keys()])];
  let nMissing = 0, missL = 0, missR = 0, maxLag = 0, maxAmp = 0, nWeak = 0;
  const segs = [];
  for (const s of all) {
    let a = L.get(s), b = R.get(s);
    /*
     * A rescued maximum stands in for the missing side.
     *
     * It then goes through the SAME lag and amplitude tests as a detected
     * peak, because once a time and an intensity exist there is no reason to
     * measure it differently — the only thing that distinguishes it is that
     * the detector did not find it on its own, and that is what the `weak`
     * criterion records. The segment stops counting as unilateral: absent and
     * faint are different findings and sharing one count would hide exactly
     * the distinction the rescue was added to draw.
     */
    if (rescued && (!a || !b)) {
      const want = a ? 'r' : 'l';
      const got = rescued.get(`${comp.id}|${s}|${want}`);
      if (got) {
        const stand = { t: got.t, intensity: got.intensity, seg: s, side: want, weak: true };
        if (want === 'r') b = stand; else a = stand;
        nWeak++;
        segs.push(s);
      }
    }
    if (!a || !b) { nMissing++; if (a) missL++; else missR++; segs.push(s); continue; }
    const lag = b.t - a.t;
    if (Math.abs(lag) > Math.abs(maxLag)) maxLag = lag;
    const den = Math.max(Math.abs(a.intensity), Math.abs(b.intensity));
    const amp = den > 0 ? (a.intensity - b.intensity) / den : 0;
    if (Math.abs(amp) > Math.abs(maxAmp)) maxAmp = amp;
    if (Math.abs(lag) > asymLag || Math.abs(amp) > asymAmp) segs.push(s);
  }
  const extentDiff = L.size - R.size;
  const reasons = [];
  if (nMissing > 0) reasons.push('unilateral');
  if (nWeak > 0) reasons.push('weak');
  if (Math.abs(maxLag) > asymLag) reasons.push('lag');
  if (Math.abs(maxAmp) > asymAmp) reasons.push('amplitude');
  if (Math.abs(extentDiff) >= asymExtent) reasons.push('extent');
  const sides = [];
  if (nMissing > 0) sides.push(missL > missR ? 'L' : (missR > missL ? 'R' : 'mixed'));
  if (Math.abs(maxLag) > asymLag) sides.push(maxLag > 0 ? 'L' : 'R');
  if (Math.abs(maxAmp) > asymAmp) sides.push(maxAmp > 0 ? 'L' : 'R');
  if (Math.abs(extentDiff) >= asymExtent) sides.push(extentDiff > 0 ? 'L' : 'R');
  const uniq = [...new Set(sides)];
  return {
    any: reasons.length > 0, reasons, nWeak,
    side: uniq.length === 1 ? uniq[0] : (uniq.length ? 'mixed' : null),
    nMissing, missingSide: nMissing ? (missL > missR ? 'L' : (missR > missL ? 'R' : 'mixed')) : null,
    maxLag, maxAmp, extL: L.size, extR: R.size, extentDiff,
    segs: segs.slice().sort((a, b) => segPosition(a) - segPosition(b)),
  };
}
