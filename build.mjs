/**
 * build.mjs — inline src/ into a single self-contained index.html.
 *
 *   node build.mjs
 *
 * The same ES modules are imported directly by the tools in tools/, so there
 * is exactly one copy of the analysis. Never hand-edit index.html.
 *
 * Module concatenation is deliberately dumb: strip import/export keywords and
 * concatenate in dependency order inside one <script>. That works because the
 * modules share a flat namespace with no name collisions, which the build
 * checks for.
 *
 * The build also embeds the source of the functions the Documentation shows,
 * taken from the very files being bundled, so the code on the page cannot
 * describe a different version from the code that runs. See SOURCE_SYMBOLS.
 */

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { docSourceMap } from './src/docsource.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SRC = path.join(__dirname, 'src');
const OUT = path.join(__dirname, 'index.html');

// dependency order
const MODULES = ['numeric.mjs', 'prominence.mjs', 'netbuilder.mjs', 'peakmetrics.mjs',
  'events.mjs', 'plot.mjs', 'vector.mjs', 'exportfig.mjs', 'ui.mjs'];

function strip(src, name) {
  let out = src
    // drop whole import statements (single and multi-line)
    .replace(/^\s*import\s+[\s\S]*?from\s+['"][^'"]+['"];?\s*$/gm, '')
    .replace(/^\s*import\s+['"][^'"]+['"];?\s*$/gm, '')
    // `export const` / `export function` / `export class` -> drop the keyword
    .replace(/^\s*export\s+(?=(const|let|var|function|class|async))/gm, '')
    // bare `export { ... }`
    .replace(/^\s*export\s*\{[^}]*\}\s*;?\s*$/gm, '');
  if (/^\s*export\s/m.test(out)) {
    throw new Error(`${name}: an export survived stripping — check the syntax`);
  }
  return `// ===== ${name} ${'='.repeat(Math.max(0, 60 - name.length))}\n${out.trim()}\n`;
}

/** Catch duplicate top-level names before they silently shadow each other. */
function checkCollisions(pieces) {
  const seen = new Map();
  const re = /^(?:const|let|var|function|class|async function)\s+([A-Za-z_$][\w$]*)/gm;
  for (const { name, code } of pieces) {
    let m;
    while ((m = re.exec(code))) {
      const id = m[1];
      if (seen.has(id) && seen.get(id) !== name) {
        throw new Error(`name collision: "${id}" declared in both ${seen.get(id)} and ${name}`);
      }
      seen.set(id, name);
    }
  }
}

const css = fs.readFileSync(path.join(SRC, 'style.css'), 'utf8');
const docs = fs.readFileSync(path.join(SRC, 'docs.html'), 'utf8');
let shell = fs.readFileSync(path.join(SRC, 'shell.html'), 'utf8');

/**
 * Every diagram is inlined into one document, so SVG marker/gradient ids share
 * a namespace with each other and with the page's element ids. A collision
 * silently points one figure's marker at another's definition.
 */
function checkIds(html, label) {
  const seen = new Set(), dupes = [];
  const re = /\sid="([^"]+)"/g;
  let m;
  while ((m = re.exec(html))) {
    if (seen.has(m[1])) dupes.push(m[1]);
    seen.add(m[1]);
  }
  if (dupes.length) throw new Error(`${label}: duplicate id(s): ${[...new Set(dupes)].join(', ')}`);
  return seen;
}
const docIds = checkIds(docs, 'docs.html');
const shellIds = checkIds(shell, 'shell.html');
for (const id of docIds) {
  if (shellIds.has(id)) throw new Error(`id "${id}" appears in both docs.html and shell.html`);
}

const pieces = MODULES.map((m) => ({
  name: m,
  code: strip(fs.readFileSync(path.join(SRC, m), 'utf8'), m),
}));
checkCollisions(pieces);

const js = `'use strict';\n(function () {\n`
  + pieces.map((p) => p.code).join('\n')
  + `\nconst DOC_SOURCE = ${JSON.stringify(docSourceMap())};\n`
  + `\nif (document.readyState === 'loading') {\n`
  + `  document.addEventListener('DOMContentLoaded', init);\n`
  + `} else { init(); }\n})();\n`;

// A literal </script> anywhere in the JS would close the tag early.
if (/<\/script/i.test(js)) throw new Error('JS contains a literal </script>');

shell = shell.replace('/*__CSS__*/', () => css);
shell = shell.replace('<!--__DOCS__-->', () => docs);
shell = shell.replace('/*__JS__*/', () => js);

if (shell.includes('__CSS__') || shell.includes('__DOCS__') || shell.includes('__JS__')) {
  throw new Error('a placeholder was not substituted');
}

fs.writeFileSync(OUT, shell);
const kb = (Buffer.byteLength(shell) / 1024).toFixed(0);
console.log(`built index.html  ${kb} kB  (${MODULES.length} modules, ${(css.length / 1024).toFixed(0)} kB css, `
  + `${(docs.length / 1024).toFixed(0)} kB docs, `
  + `${(JSON.stringify(docSourceMap()).length / 1024).toFixed(0)} kB embedded source)`);
if (Buffer.byteLength(shell) > 1100 * 1024) {
  console.warn('WARNING: over the 1100 kB soft budget — this file is emailed around');
}
