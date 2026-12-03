# Segmental calcium events — analysis

A single-file browser tool for segmental calcium-imaging recordings of
*Drosophila* larvae: it finds peaks, links them into bilateral events,
classifies those events by direction and extent, tests them for left–right
asymmetry, and measures every peak.

Open `index.html` in a browser. There is nothing to install, no server, and
no upload — the file reads your CSVs locally and never sends them anywhere.
It works from a USB stick or an email attachment.

## What it does

| step | method |
|---|---|
| read | one column per ROI, `Mean(<segment><side>)`, time from the frame rate |
| normalise | ΔF/F₀ against a rolling baseline, F₀ = 10th percentile of the window |
| smooth | Gaussian, σ = a thousandth of the recording length |
| detrend | asymmetric least squares |
| detect | prominence, threshold = a multiple of each trace's own noise |
| measure | amplitude, rise, decay, duration, rise and fall rates, truncation |
| link | connected components of a bilateral network on peak time |
| classify | ten classes from direction, extent and duration |
| asymmetry | four independent tests per event |
| report | figures, tables, CSV, a multi-page PDF, and a methods section |

Load several recordings at once and they are analysed under the same
parameters and compared as a group.

## The Documentation tab shows the code

Every step in the Documentation is followed by the source of the function
that performs it, taken from the file the page was built from. When the page
loads it compares each block against the live function with
`Function.prototype.toString()` and marks it ✓ only if they agree; a block
that cannot be verified says so rather than showing code that may not be what
ran. The same comparison runs in the test suite, so a mismatch fails the
build instead of reaching a reader.

This exists because a methods section is a claim about what the software did.
Here the claim can be checked without reading the repository.

## CSV format

One row per frame, one column per ROI:

```
Mean(t2l),Mean(t2r),Mean(t3l),…,Mean(a6r)
118.44,121.07,115.90,…,131.22
```

Columns may be in any order; segments are sorted anterior to posterior on
import. Left and right are `l` and `r`. There is no time column — the frame
rate in the toolbar sets the time base.

## Parity with the laboratory's Python

Two conventions follow an existing Python pipeline and are not what a reader
would guess:

- the Gaussian width is `(sigma / 1000) × n_frames`, so the value entered is
  not a number of frames and the same setting smooths a long recording more
  than a short one;
- the prominence threshold is `std(trace) × sensitivity / 20`, so sensitivity
  10 means half a standard deviation and sensitivity 6 means 0.30 of one.

Both are asserted in `tools/selftest.mjs` as formulas rather than as
remembered numbers, so a change on either side shows up as a failing test
before it shows up in a result.

## Reproducing an analysis

The **link** button copies a URL that restores every setting, and **save
settings** writes the same thing as JSON. Neither carries the recording.
Quote the settings file, or the parameter table on the last sheet of the
Report PDF, alongside a figure, and the analysis can be repeated exactly.

## Building

`index.html` is generated; never edit it by hand.

```
node build.mjs          # bundle src/ into index.html
node tools/selftest.mjs # numeric conventions, documented source, pipeline
```

No dependencies, no build toolchain — Node is used only to concatenate the
modules and to run the tests. The sources in `src/` are plain ES modules and
can be imported directly.

## Licence and citation

MIT, see `LICENSE`. If this tool contributed to published work, please cite
the repository and state the parameter settings used; the Report PDF's
methods sheet writes them out for you.
