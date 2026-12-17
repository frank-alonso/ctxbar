'use strict';
// How many times this session has compacted.
//
// The context bar resets to near-empty after every compaction, so on its own
// it cannot tell a fresh session from one that has been summarised three
// times over — and each summary of a summary loses detail. Claude Code writes
// a `compact_boundary` record into the transcript each time it compacts,
// tagged `auto` or `manual`, which makes the transcript the one source that
// knows the whole history, including compactions from before ctxbar ran.
//
// Transcripts run to tens of megabytes and the status line repaints
// constantly, so the scan is incremental: a small cache in the temp directory
// remembers how far into the file has been read and what was found there, and
// each render reads only what was appended since.

const fs = require('fs');
const os = require('os');
const path = require('path');

const { isSafeSessionId, writeJsonAtomic } = require('./bridge');

const GLYPH = '\u27F2';   // ⟲
const CHUNK_BYTES = 1024 * 1024;
// A ceiling on one render's reading. A transcript bigger than this is finished
// over the next few repaints rather than stalling one of them.
const MAX_BYTES_PER_SCAN = 64 * 1024 * 1024;
const NEWLINE = 0x0a;
const MARKER = Buffer.from('compact_boundary');

const DIM = '\x1b[2m';
const YELLOW = '\x1b[33m';
const ORANGE = '\x1b[38;5;208m';
const RESET = '\x1b[0m';

function emptyTally() {
  return { auto: 0, manual: 0, lastAt: null, lastPreTokens: null };
}

/**
 * Read one transcript line as a compaction record, or null if it is not one.
 * Anything without `trigger: 'manual'` counts as automatic: that is the case
 * worth noticing, and an unrecognised trigger is far likelier to be a new kind
 * of automatic compaction than a user typing /compact.
 */
function parseBoundary(line) {
  if (typeof line !== 'string' || line.indexOf('compact_boundary') === -1) return null;
  let rec;
  try {
    rec = JSON.parse(line);
  } catch (e) {
    return null;
  }
  if (!rec || typeof rec !== 'object' || rec.type !== 'system' || rec.subtype !== 'compact_boundary') return null;
  const meta = (rec.compactMetadata && typeof rec.compactMetadata === 'object') ? rec.compactMetadata : {};
  const at = typeof rec.timestamp === 'string' ? Date.parse(rec.timestamp) : NaN;
  return {
    trigger: meta.trigger === 'manual' ? 'manual' : 'auto',
    at: Number.isFinite(at) ? Math.floor(at / 1000) : null,
    preTokens: Number.isFinite(meta.preTokens) ? meta.preTokens : null,
  };
}

/** Fold every compaction record in `text` into `tally`, returning a new one. */
function tallyText(text, tally) {
  const next = Object.assign(emptyTally(), tally);
  if (typeof text !== 'string' || text.indexOf('compact_boundary') === -1) return next;
  for (const line of text.split('\n')) {
    const b = parseBoundary(line);
    if (!b) continue;
    next[b.trigger] += 1;
    if (b.at !== null && (next.lastAt === null || b.at >= next.lastAt)) {
      next.lastAt = b.at;
      next.lastPreTokens = b.preTokens;
    }
  }
  return next;
}

function cachePath(sessionId, tmpDir) {
  return path.join(tmpDir || os.tmpdir(), `ctxbar-${sessionId}-compactions.json`);
}

function readCache(sessionId, tmpDir) {
  try {
    const c = JSON.parse(fs.readFileSync(cachePath(sessionId, tmpDir), 'utf8'));
    if (!c || typeof c !== 'object' || typeof c.path !== 'string' ||
        !Number.isInteger(c.offset) || c.offset < 0 ||
        !Number.isInteger(c.auto) || !Number.isInteger(c.manual)) return null;
    return c;
  } catch (e) {
    return null;
  }
}

/**
 * Bring the session's tally up to date with its transcript and return it, or
 * null when it cannot be known. Best-effort and silent, like everything that
 * runs on a repaint.
 *
 * Only whole lines are consumed: the host may be mid-write on the last one,
 * so a trailing fragment is left for the next render. A transcript shorter
 * than the cached offset, or a different path, means the cache describes some
 * other file, and the scan starts over rather than adding to a stale count.
 *
 * @returns {{auto:number, manual:number, lastAt:number|null, lastPreTokens:number|null}|null}
 */
function scanTranscript(transcriptPath, sessionId, { tmpDir, maxBytes = MAX_BYTES_PER_SCAN } = {}) {
  if (typeof transcriptPath !== 'string' || !transcriptPath) return null;
  if (!isSafeSessionId(sessionId)) return null;

  let fd;
  try {
    fd = fs.openSync(transcriptPath, 'r');
  } catch (e) {
    // The host names the transcript before it writes the first line of it, so
    // a missing file at the start of a session is a true zero. Any other
    // failure is an honest "unknown".
    return e && e.code === 'ENOENT' ? emptyTally() : null;
  }

  try {
    const size = fs.fstatSync(fd).size;
    let cache = readCache(sessionId, tmpDir);
    if (!cache || cache.path !== transcriptPath || cache.offset > size) {
      cache = Object.assign({ path: transcriptPath, offset: 0 }, emptyTally());
    }

    let tally = { auto: cache.auto, manual: cache.manual, lastAt: cache.lastAt, lastPreTokens: cache.lastPreTokens };
    let offset = cache.offset;
    const end = Math.min(size, offset + maxBytes);
    let carry = Buffer.alloc(0);
    let pos = offset;
    const chunk = Buffer.alloc(CHUNK_BYTES);

    while (pos < end) {
      const n = fs.readSync(fd, chunk, 0, Math.min(CHUNK_BYTES, end - pos), pos);
      if (n <= 0) break;
      pos += n;
      const buf = carry.length ? Buffer.concat([carry, chunk.subarray(0, n)]) : chunk.subarray(0, n);
      const lastNl = buf.lastIndexOf(NEWLINE);
      if (lastNl === -1) {
        carry = Buffer.from(buf);
        continue;
      }
      const whole = buf.subarray(0, lastNl + 1);
      // Decoding and splitting megabytes of text to find nothing is the
      // common case, so look for the marker in the raw bytes first.
      if (whole.indexOf(MARKER) !== -1) tally = tallyText(whole.toString('utf8'), tally);
      offset += whole.length;
      carry = Buffer.from(buf.subarray(lastNl + 1));
    }

    // A single line longer than the whole read window would otherwise pin the
    // scan in place forever. Step over it: what lands mid-line next time fails
    // to parse and is skipped, which is the right outcome for a line that size.
    if (offset === cache.offset && end < size && end > offset) offset = end;

    const changed = offset !== cache.offset || cache.path !== transcriptPath ||
      tally.auto !== cache.auto || tally.manual !== cache.manual;
    if (changed) {
      writeJsonAtomic(cachePath(sessionId, tmpDir), Object.assign({ path: transcriptPath, offset }, tally));
    }
    return tally;
  } catch (e) {
    return null;
  } finally {
    try { fs.closeSync(fd); } catch (e) { /* already closed */ }
  }
}

/** Seconds -> '45s', '12m', '3h', '2d'. */
function formatAgo(seconds) {
  if (!Number.isFinite(seconds) || seconds < 0) return '';
  if (seconds < 60) return `${Math.floor(seconds)}s`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)}h`;
  return `${Math.floor(seconds / 86400)}d`;
}

/** 'none' below the first threshold, then 'warn', then 'high'. */
function compactionSeverity(total, opts) {
  const c = opts.compactions;
  if (total >= c.highAt) return 'high';
  if (total >= c.warnAt) return 'warn';
  return 'none';
}

/**
 * The segment. Always says something once the count is known, zero included,
 * so a clean session reads as "nothing has compacted" rather than looking
 * like a segment that never installed. The word sits beside the number, so
 * the count reads without knowing the glyph or seeing the colour.
 *
 *   ⟲ 0 compactions                    dim
 *   ⟲ 1 compaction                     dim
 *   ⟲ 2 compactions                    yellow: a summary of a summary
 *   ⟲ 3 compactions · new session?     orange: worth starting fresh
 *   ⟲ 3 compactions (1 manual)         manual /compact runs counted and named
 *   ⟲ 2 compactions · last 12m ago     with showLast
 *
 * `label: 'short'` gives the narrow form, `⟲0` / `⟲3 new session?`.
 *
 * Every compaction counts toward the colour, manual ones included: a summary
 * loses detail however it was asked for. A tally that could not be read at
 * all renders nothing rather than a zero it does not know to be true.
 */
function renderCompactions(tally, opts, now) {
  if (!tally || typeof tally !== 'object') return '';
  const auto = Number.isInteger(tally.auto) ? tally.auto : 0;
  const manual = Number.isInteger(tally.manual) ? tally.manual : 0;
  const total = auto + manual;
  const c = opts.compactions;
  if (total <= 0 && !c.showZero) return '';

  const short = c.label === 'short';
  const severity = compactionSeverity(total, opts);
  const parts = [];
  let head = short
    ? `${GLYPH}${total}`
    : `${GLYPH} ${total} ${total === 1 ? 'compaction' : 'compactions'}`;
  if (manual > 0) head += ` (${manual} manual)`;
  parts.push(head);
  if (c.showLast && total > 0 && Number.isFinite(tally.lastAt)) {
    const t = typeof now === 'number' ? now : Math.floor(Date.now() / 1000);
    const ago = formatAgo(t - tally.lastAt);
    if (ago) parts.push(short ? `${ago} ago` : `last ${ago} ago`);
  }
  if (severity === 'high' && c.suggestNewSession) parts.push('new session?');

  const text = parts.join(short ? ' ' : ' \u00B7 ');
  if (!opts.color) return text;
  const code = severity === 'high' ? ORANGE : severity === 'warn' ? YELLOW : DIM;
  return code + text + RESET;
}

module.exports = {
  GLYPH,
  MAX_BYTES_PER_SCAN,
  emptyTally,
  parseBoundary,
  tallyText,
  cachePath,
  scanTranscript,
  formatAgo,
  compactionSeverity,
  renderCompactions,
};
