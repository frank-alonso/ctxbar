'use strict';
// The bridge file is how the statusline (which sees context metrics) talks to
// the monitor hook (which does not). The statusline writes one small JSON blob
// per render; the monitor reads it after each tool call.

const fs = require('fs');
const os = require('os');
const path = require('path');

/**
 * A session id reaches us from the host and is interpolated straight into a
 * filename, so anything that could climb out of the temp directory is refused
 * outright rather than sanitized — a mangled id is not worth guessing at.
 */
function isSafeSessionId(sessionId) {
  return typeof sessionId === 'string' &&
    sessionId.length > 0 &&
    sessionId.length <= 128 &&
    !/[/\\]|\.\./.test(sessionId) &&
    !/[\0]/.test(sessionId);
}

function bridgePath(sessionId, tmpDir) {
  return path.join(tmpDir || os.tmpdir(), `ctxbar-${sessionId}.json`);
}

function sentinelPath(sessionId, tmpDir) {
  return path.join(tmpDir || os.tmpdir(), `ctxbar-${sessionId}-warned.json`);
}

/**
 * Persist the metrics the monitor needs. `usedPct` is deliberately the RAW
 * figure, not the buffer-normalized one the bar draws: the bar answers "how
 * much usable room is left", while a warning shown to the model should quote
 * the same number the host's own /context reports, or the two disagree by
 * double digits and the model trusts neither.
 *
 * Best-effort — a failed write must never break the statusline.
 * @returns {boolean} whether the write landed
 */
function writeBridge(sessionId, metrics, { tmpDir, now } = {}) {
  if (!isSafeSessionId(sessionId)) return false;
  return writeJsonAtomic(bridgePath(sessionId, tmpDir), {
    session_id: sessionId,
    remaining_percentage: metrics.remainingPct,
    used_pct: metrics.rawUsedPct,
    normalized_used_pct: metrics.normalizedUsedPct,
    tokens: metrics.tokens,
    compaction_threshold: metrics.threshold,
    context_window_size: metrics.contextWindowSize,
    timestamp: typeof now === 'number' ? now : Math.floor(Date.now() / 1000),
  });
}

/**
 * Write via a pid-suffixed temp file and rename.
 *
 * Tool calls run in parallel, so two hooks can be writing here at once. A
 * plain truncating write lets one of them read the half-written result, and a
 * bridge file that fails to parse looks exactly like "no warning has ever
 * fired" — which re-arms the warning instead of suppressing it.
 */
function writeJsonAtomic(file, data) {
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(data));
    fs.renameSync(tmp, file);
    return true;
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch (e2) { /* nothing left to clean up */ }
    return false;
  }
}

/** Read metrics back. Returns null when absent, unreadable, or malformed. */
function readBridge(sessionId, { tmpDir } = {}) {
  if (!isSafeSessionId(sessionId)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(bridgePath(sessionId, tmpDir), 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch (e) {
    return null;
  }
}

/** Metrics older than `staleSeconds` describe a session that has moved on. */
function isStale(metrics, staleSeconds, now) {
  if (!metrics || typeof metrics.timestamp !== 'number') return false;
  const t = typeof now === 'number' ? now : Math.floor(Date.now() / 1000);
  return (t - metrics.timestamp) > staleSeconds;
}

function readSentinel(sessionId, { tmpDir } = {}) {
  if (!isSafeSessionId(sessionId)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(sentinelPath(sessionId, tmpDir), 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch (e) {
    return null;
  }
}

function writeSentinel(sessionId, data, { tmpDir } = {}) {
  if (!isSafeSessionId(sessionId)) return false;
  return writeJsonAtomic(sentinelPath(sessionId, tmpDir), data);
}

/** Forget the debounce state entirely, so the next crossing warns at once. */
function clearSentinel(sessionId, { tmpDir } = {}) {
  if (!isSafeSessionId(sessionId)) return false;
  try {
    fs.unlinkSync(sentinelPath(sessionId, tmpDir));
    return true;
  } catch (e) {
    return e && e.code === 'ENOENT';
  }
}

module.exports = {
  isSafeSessionId, bridgePath, sentinelPath,
  writeBridge, readBridge, isStale,
  readSentinel, writeSentinel, clearSentinel,
  writeJsonAtomic,
};
