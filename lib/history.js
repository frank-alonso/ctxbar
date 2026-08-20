'use strict';
// A short history of token counts per session, so the meter can say how fast
// the window is filling and not merely how full it is.
//
// The status line is a fresh process on every repaint, so nothing survives in
// memory. Samples go to a small file in the temp directory, capped, keyed on
// session id — the same place and the same discipline as the bridge file.

const fs = require('fs');
const os = require('os');
const path = require('path');

const { isSafeSessionId, writeJsonAtomic } = require('./bridge');

const MAX_SAMPLES = 40;
// Below this the rate is one noisy difference over a rounding error.
const MIN_SPAN_SECONDS = 90;
// A drop this large means compaction ran or the session was cleared; the
// history before it describes a conversation that no longer exists.
const RESET_DROP_RATIO = 0.85;

function historyPath(sessionId, tmpDir) {
  return path.join(tmpDir || os.tmpdir(), `ctxbar-${sessionId}-history.json`);
}

function readHistory(sessionId, { tmpDir } = {}) {
  if (!isSafeSessionId(sessionId)) return [];
  try {
    const parsed = JSON.parse(fs.readFileSync(historyPath(sessionId, tmpDir), 'utf8'));
    if (!parsed || !Array.isArray(parsed.samples)) return [];
    return parsed.samples.filter(s =>
      Array.isArray(s) && s.length === 2 &&
      Number.isFinite(s[0]) && Number.isFinite(s[1]));
  } catch (e) {
    return [];
  }
}

/**
 * Add a sample and return the trimmed series.
 *
 * Samples arrive as fast as the status line repaints, which is far denser than
 * the signal needs, so a new one replaces the last when they share a second —
 * otherwise a burst of repaints would flush the whole window of history and
 * leave a span too short to measure.
 */
function appendSample(samples, at, tokens) {
  const next = samples.slice();
  const last = next[next.length - 1];

  if (last && last[0] === at) next[next.length - 1] = [at, tokens];
  else next.push([at, tokens]);

  // Compaction resets the baseline; keeping the pre-compaction samples would
  // average a cliff into the rate and report a wildly negative slope.
  for (let i = next.length - 1; i > 0; i--) {
    if (next[i][1] < next[i - 1][1] * RESET_DROP_RATIO) return next.slice(i);
  }
  return next.length > MAX_SAMPLES ? next.slice(next.length - MAX_SAMPLES) : next;
}

function writeHistory(sessionId, samples, { tmpDir } = {}) {
  if (!isSafeSessionId(sessionId)) return false;
  return writeJsonAtomic(historyPath(sessionId, tmpDir), { session_id: sessionId, samples });
}

/**
 * Tokens per second across the series, or null when there isn't enough of it
 * to say. Uses the endpoints rather than a fitted line: context grows in
 * steps, and a regression over a step function mostly reports how recently
 * the last step happened.
 *
 * @returns {number|null} tokens/second, or null
 */
function burnRate(samples) {
  if (!Array.isArray(samples) || samples.length < 2) return null;
  const first = samples[0];
  const last = samples[samples.length - 1];
  const span = last[0] - first[0];
  if (span < MIN_SPAN_SECONDS) return null;

  const rate = (last[1] - first[1]) / span;
  return rate > 0 ? rate : null;
}

/**
 * Seconds until the token count reaches `threshold` at the current rate, or
 * null when that can't be said. Deliberately refuses rather than guessing:
 * a made-up ETA in peripheral vision is worse than no ETA.
 *
 * @returns {number|null} seconds
 */
function secondsUntil(samples, tokens, threshold) {
  const rate = burnRate(samples);
  if (rate === null) return null;
  const remaining = Number(threshold) - Number(tokens);
  if (!Number.isFinite(remaining)) return null;
  if (remaining <= 0) return 0;
  return remaining / rate;
}

module.exports = {
  MAX_SAMPLES,
  MIN_SPAN_SECONDS,
  RESET_DROP_RATIO,
  historyPath,
  readHistory,
  appendSample,
  writeHistory,
  burnRate,
  secondsUntil,
};
