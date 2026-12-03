/**
 * docsource.mjs — which functions the Documentation shows, and how their
 * source is cut out of the files that are being bundled.
 *
 * This lives apart from build.mjs so that the test suite can check the same
 * slices the build embeds, without running the build and writing a file as a
 * side effect of importing it. One definition, two readers.
 */

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

export const SRC_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)));

/**
 * The functions the Documentation quotes, in pipeline order.
 *
 * Each entry is a top-level declaration in one of the bundled modules. The
 * slice is taken from the file being bundled in the same build, so the text
 * shown and the code running cannot be different versions of each other —
 * and the page checks that again at load time against the live function. A
 * documented symbol that cannot be found fails the build rather than quietly
 * disappearing from the page.
 */
export const SOURCE_SYMBOLS = [
  ['events.mjs', 'parseCSV'],
  ['events.mjs', 'rollingDFF'],
  ['peakmetrics.mjs', 'smoothingSamples'],
  ['prominence.mjs', 'gaussianFilter1d'],
  ['peakmetrics.mjs', 'removeDrift'],
  ['peakmetrics.mjs', 'alsBaseline'],
  ['prominence.mjs', 'madSigma'],
  ['prominence.mjs', 'prominenceForSensitivity'],
  ['prominence.mjs', 'findPeaks'],
  ['events.mjs', 'prominenceBursts'],
  ['prominence.mjs', 'peakBoundaries'],
  ['peakmetrics.mjs', 'peakMetrics'],
  ['netbuilder.mjs', 'buildActivityNetwork'],
  ['netbuilder.mjs', 'classifyComponents'],
  ['netbuilder.mjs', 'componentAsymmetry'],
  ['events.mjs', 'asymSegFilter'],
  ['events.mjs', 'countsByType'],
  ['events.mjs', 'transitionMatrixPooled'],
  ['events.mjs', 'asymmetryChance'],
  ['events.mjs', 'bleachFraction'],
  ['ui.mjs', 'pmWilcoxon'],
  ['ui.mjs', 'pmMannWhitney'],
  ['ui.mjs', 'pmSpearman'],
  ['ui.mjs', 'buildMethodsBlocks'],
];

/**
 * Cut one top-level declaration, with the comment block above it, out of a
 * module.
 *
 * The span runs from the start of that comment to the line before the next
 * column-0 declaration. Textual rather than parsed: in this codebase every
 * top-level declaration begins at column 0 and nothing else does, which makes
 * the rule exact where a brace-counting scan is thrown off by any regex
 * literal containing a brace or a slash — and a wrong span here would publish
 * the wrong code under the right name, which is the one failure this whole
 * mechanism exists to prevent.
 */
export function sliceSymbol(file, name) {
  const lines = fs.readFileSync(path.join(SRC_DIR, file), 'utf8').split('\n');
  const decl = /^(export\s+)?(async\s+)?(function|const|let|var|class)\s+([A-Za-z_$][\w$]*)/;
  let start = -1, next = lines.length;
  for (let i = 0; i < lines.length; i++) {
    const m = decl.exec(lines[i]);
    if (!m) continue;
    if (start >= 0) { next = i; break; }
    if (m[4] === name) start = i;
  }
  if (start < 0) throw new Error(`${file}: documented symbol "${name}" not found`);

  let top = start;
  if (top > 0 && /^\s*\*\//.test(lines[top - 1])) {
    let k = top - 1;
    while (k > 0 && !/^\s*\/\*/.test(lines[k])) k--;
    top = k;
  }
  while (next > start + 1 && lines[next - 1].trim() === '') next--;
  return lines.slice(top, next).join('\n');
}

export function docSourceMap() {
  const out = {};
  for (const [file, name] of SOURCE_SYMBOLS) out[name] = { file, code: sliceSymbol(file, name) };
  return out;
}
