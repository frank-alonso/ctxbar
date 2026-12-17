#!/usr/bin/env node
'use strict';
// ctxbar statusline hook.
//
// Claude Code pipes a JSON payload to this command on stdin every time it
// repaints the status line, and prints whatever comes back on stdout. That
// makes this the hottest script in the session: it must be fast, and it must
// fail silently. Any error path here prints nothing and exits 0 rather than
// leaving an error where the status line should be.

const { resolveConfig } = require('../lib/config');
const { renderStatusline } = require('../lib/statusline');
const { readMetrics } = require('../lib/meter');
const { writeBridge } = require('../lib/bridge');
const { scanTranscript } = require('../lib/compactions');
const { readHistory, appendSample, writeHistory, secondsUntil } = require('../lib/history');
const { execFileSync } = require('child_process');

const STDIN_TIMEOUT_MS = 3000;

/** Current branch, or '' if this isn't a repo / git isn't available. */
function gitBranch(cwd) {
  try {
    return execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 500,
    }).trim();
  } catch (e) {
    return '';
  }
}

function main(raw) {
  let data;
  try {
    data = JSON.parse(raw);
  } catch (e) {
    return '';
  }
  // JSON.parse('null') succeeds and yields null, and 'true' yields a boolean.
  if (!data || typeof data !== 'object') return '';
  const cwd = (data.workspace && data.workspace.current_dir) || process.cwd();
  const opts = resolveConfig({ dir: cwd });

  // Hand the monitor hook the metrics it can't see for itself. Best-effort:
  // the status line still renders if this fails.
  const metrics = readMetrics(data, opts, process.env);
  let etaSeconds = null;

  if (metrics && opts.showEta && metrics.tokens > 0) {
    // Each repaint contributes one sample; the rate comes from how the series
    // has moved. Entirely best-effort — a status line that could not write its
    // history still renders, just without an estimate.
    try {
      const now = Math.floor(Date.now() / 1000);
      const samples = appendSample(readHistory(data.session_id), now, metrics.tokens);
      writeHistory(data.session_id, samples);
      etaSeconds = secondsUntil(samples, metrics.tokens, metrics.threshold);
    } catch (e) { /* no estimate this render */ }
  }

  if (metrics) {
    writeBridge(data.session_id, {
      remainingPct: Math.max(0, 100 - metrics.usedPct),
      rawUsedPct: metrics.rawUsedPct,
      normalizedUsedPct: metrics.usedPct,
      tokens: metrics.tokens,
      threshold: metrics.threshold,
      contextWindowSize: metrics.windowSize,
    });
  }

  // Only pay for the transcript scan when the segment is on.
  let compactions = null;
  if (opts.segments.includes('compactions')) {
    try {
      compactions = scanTranscript(data.transcript_path, data.session_id);
    } catch (e) { /* segment renders empty */ }
  }

  return renderStatusline(data, opts, {
    compactions,
    cwd,
    env: process.env,
    now: Math.floor(Date.now() / 1000),
    etaSeconds,
    getBranch: () => gitBranch(cwd),
  });
}

if (require.main === module) {
  let input = '';
  // Guard against a stdin that never closes (seen with pipe quirks on Windows
  // and Git Bash) — a hung status line hook hangs the prompt with it.
  const timer = setTimeout(() => process.exit(0), STDIN_TIMEOUT_MS);
  // A consumer that closes the pipe early would otherwise kill the process
  // with EPIPE, which the host reports as a hook error.
  process.stdout.on('error', () => {});
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', chunk => { input += chunk; });
  process.stdin.on('error', () => process.exit(0));
  process.stdin.on('end', () => {
    clearTimeout(timer);
    let out = '';
    try {
      out = main(input);
    } catch (e) {
      out = '';
    }
    process.stdout.write(out);
  });
}

module.exports = { main, gitBranch };
