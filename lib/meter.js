'use strict';
// The context meter itself: pure functions, no I/O. Everything here takes
// plain numbers and options and returns strings, so the whole renderer is
// testable without feeding stdin to a hook.

const ANSI = Object.freeze({
  reset: '\x1b[0m',
  green: '\x1b[32m',
  yellow: '\x1b[33m',
  orange: '\x1b[38;5;208m',
  red: '\x1b[31m',
  blinkRed: '\x1b[5;31m',
});

const MIN_COMPACT_WINDOW = 100000;   // documented floor for the setting

// Claude Code reserves room at the top of the window before compacting: space
// for one full model response, capped, plus a fixed headroom. Derived rather
// than hardcoded as a single 33,000 — the cap only binds for models whose max
// output is at least 20,000, and a lowered CLAUDE_CODE_MAX_OUTPUT_TOKENS
// shrinks the reserve with it.
const OUTPUT_RESERVE_CAP = 20000;
const COMPACT_HEADROOM = 13000;
const DEFAULT_MAX_OUTPUT_TOKENS = 20000;

// Compaction arms early, at a fraction below the hard threshold. This is the
// gap behind the perennial "it compacted at 72%, it used to be 83%" reports:
// both numbers are real, they are just different arms.
const PRECOMPUTE_FRACTION = 0.2;

/**
 * A finite number, or null. Deliberately stricter than Number(): booleans and
 * empty strings coerce to 0 and 1, and a payload field that arrives as `true`
 * is malformed data, not a percentage of one.
 */
function numeric(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string' && value.trim()) {
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

/**
 * The window size the host reports, or the configured fallback when it says
 * nothing.
 */
function windowSize(contextWindow, fallback) {
  const size = numeric(contextWindow && contextWindow.context_window_size);
  if (size !== null && size > 0) return size;
  const fb = numeric(fallback);
  return fb !== null && fb > 0 ? fb : 1000000;
}

/**
 * Parse a token amount in any of the forms the auto-compact setting accepts:
 * a plain count (`200000`), a `k`/`M` suffix (`500k`, `1M`), or a bare number
 * from 100 to 1000 meaning thousands (`200` → 200,000).
 *
 * Returns null for anything unparseable. Strictness matters here: a sloppy
 * parse of `500k` as 500 would put the compaction threshold three orders of
 * magnitude too low and pin the bar at 100% for an entire session.
 *
 * @returns {number|null} tokens
 */
function parseTokenAmount(raw) {
  if (typeof raw === 'number') {
    return Number.isFinite(raw) && raw > 0 ? scaleBareCount(raw) : null;
  }
  if (typeof raw !== 'string') return null;

  const text = raw.trim();
  const match = /^(\d+(?:\.\d+)?)\s*([kKmM]?)$/.exec(text);
  if (!match) return null;

  const value = Number(match[1]);
  if (!Number.isFinite(value) || value <= 0) return null;

  const suffix = match[2].toLowerCase();
  if (suffix === 'k') return Math.round(value * 1000);
  if (suffix === 'm') return Math.round(value * 1000000);
  return scaleBareCount(value);
}

/** A bare number from 100 to 1000 means thousands; anything larger is literal. */
function scaleBareCount(value) {
  return value >= 100 && value <= 1000 ? Math.round(value * 1000) : Math.round(value);
}

/**
 * The token count at which auto-compaction fires.
 *
 * There is no fixed reserve and the payload does not carry this number, so it
 * has to be resolved from the same places Claude Code reads it, in the same
 * precedence order: the environment variable wins, then whatever the user has
 * configured, then the model's own limit — which is the documented default,
 * auto-compaction firing as the conversation reaches the context window rather
 * than at some percentage below it.
 *
 * The result is clamped to the window: Claude Code caps it there too, and a
 * threshold above the window would make the bar unable to reach 100%.
 *
 * @param {number} size - the context window in tokens
 * @param {object} opts - resolved config
 * @param {object} env - environment
 * @returns {number} tokens
 */
function resolveCompactionThreshold(size, opts, env) {
  return compactionArms(size, opts, env).hard;
}

/**
 * Both thresholds at which compaction can fire, in tokens.
 *
 *   effective = window − min(maxOutputTokens, 20000)
 *   hard      = effective − 13000
 *   early     = min(effective − effective × 0.2, hard)
 *
 * On a 1M window that gives 967,000 and 784,000; on 200K, 167,000 and
 * 144,000. The hard arm is fixed. The early arm's fraction is fetched from a
 * remote gate and can move without a release, so treat it as indicative.
 *
 * @returns {{effective: number, hard: number, early: number, window: number}}
 */
function compactionArms(size, opts, env) {
  const e = env || {};
  const o = opts || {};

  // The environment variable is documented to accept only a plain token count,
  // but parsing the suffixed forms too costs nothing and fails safer than
  // misreading "500k" as 500.
  const fromEnv = parseTokenAmount(e.CLAUDE_CODE_AUTO_COMPACT_WINDOW);
  const configured = fromEnv != null ? fromEnv : parseTokenAmount(o.autoCompactWindow);

  // Claude Code caps a configured window at the model's own.
  const window = configured == null ? size : Math.min(Math.max(configured, Math.min(MIN_COMPACT_WINDOW, size)), size);

  const maxOutput = numeric(e.CLAUDE_CODE_MAX_OUTPUT_TOKENS) !== null
    ? numeric(e.CLAUDE_CODE_MAX_OUTPUT_TOKENS)
    : (numeric(o.maxOutputTokens) !== null ? numeric(o.maxOutputTokens) : DEFAULT_MAX_OUTPUT_TOKENS);

  const effective = Math.max(1, window - Math.min(Math.max(maxOutput, 0), OUTPUT_RESERVE_CAP));
  const hard = Math.max(1, effective - COMPACT_HEADROOM);

  const fraction = numeric(o.precomputeFraction) !== null ? numeric(o.precomputeFraction) : PRECOMPUTE_FRACTION;
  const early = Math.max(1, Math.min(effective - Math.round(effective * fraction), hard));

  return { effective, hard, early, window };
}

/**
 * Tokens currently occupying the context window.
 *
 * Input-only, deliberately: the host derives its own percentage from input
 * plus cache reads and writes and excludes output tokens, so counting output
 * would print a figure that disagrees with /context.
 *
 * Prefers the host's pre-summed `total_input_tokens`, then falls back to
 * adding up `current_usage` — which is null before the first API call of a
 * session, and again after /compact until the next one repopulates it — and
 * finally to reconstructing the count from the reported percentage.
 *
 * @returns {number} tokens, or 0 when the host has reported nothing usable
 */
function contextTokens(contextWindow, size) {
  if (!contextWindow || typeof contextWindow !== 'object') return 0;

  const preSummed = numeric(contextWindow.total_input_tokens);
  if (preSummed !== null && preSummed > 0) return preSummed;

  const usage = contextWindow.current_usage;
  if (usage && typeof usage === 'object') {
    const summed = (Number(usage.input_tokens) || 0) +
      (Number(usage.cache_creation_input_tokens) || 0) +
      (Number(usage.cache_read_input_tokens) || 0);
    if (summed > 0) return summed;
  }

  // Last resort: rebuild the count from whichever percentage is present.
  const used = numeric(contextWindow.used_percentage);
  if (used !== null && Number.isFinite(size)) return (used / 100) * size;

  const remaining = numeric(contextWindow.remaining_percentage);
  if (remaining !== null && Number.isFinite(size)) return ((100 - remaining) / 100) * size;
  return 0;
}

/**
 * How far through the usable conversation we are, as a percentage.
 *
 * 100 means auto-compaction is firing now. When the threshold equals the
 * window — the default — this matches the host's own reported percentage; when
 * the user has lowered the threshold, it correctly runs ahead of it.
 *
 * @returns {number} integer 0-100
 */
function usedPctOf(tokens, threshold) {
  const t = numeric(tokens);
  const limit = numeric(threshold);
  if (t === null || limit === null || limit <= 0) return 0;
  return Math.max(0, Math.min(100, Math.round((t / limit) * 100)));
}

/** Raw used-percent against the full window — what the host's /context reports. */
function rawUsedPct(contextWindow) {
  const cw = contextWindow || {};
  const used = numeric(cw.used_percentage);
  if (used !== null) return Math.max(0, Math.min(100, Math.round(used)));
  const remaining = numeric(cw.remaining_percentage);
  if (remaining !== null) return Math.max(0, Math.min(100, Math.round(100 - remaining)));
  return 0;
}

/**
 * Classify a used-percent into a severity band.
 * @returns {'ok'|'warn'|'high'|'critical'}
 */
function severityFor(usedPct, thresholds) {
  if (usedPct < thresholds.ok) return 'ok';
  if (usedPct < thresholds.warn) return 'warn';
  if (usedPct < thresholds.high) return 'high';
  return 'critical';
}

/** Draw the block bar. A cell only fills once fully earned, so the bar reads
 *  full at a true 100% and not a moment earlier. */
function renderBar(usedPct, opts, markPct) {
  const width = opts.width;
  const pct = numeric(usedPct);
  const clamped = pct === null ? 0 : Math.max(0, Math.min(100, pct));
  const filled = Math.min(width, Math.floor((clamped / 100) * width));

  const cells = [];
  for (let i = 0; i < width; i++) cells.push(i < filled ? opts.filledChar : opts.emptyChar);

  // Mark where compaction may arm early — but only while that cell is still
  // empty. Once usage has passed it the mark has nothing left to warn about,
  // and overwriting a filled cell would read as a gap in the bar.
  const mark = numeric(markPct);
  if (opts.earlyArmChar && mark !== null && mark > 0 && mark < 100) {
    const at = Math.min(width - 1, Math.floor((mark / 100) * width));
    if (at >= filled) cells[at] = opts.earlyArmChar;
  }
  return cells.join('');
}

/** 1234 -> '1k', 1_500_000 -> '1.5M'. Promotes to M when k-rounding would hit 1000. */
function formatTokens(tokens) {
  const n = numeric(tokens);
  if (n === null || n <= 0) return '0';
  const rounded = Math.round(n);
  if (rounded >= 1000000 || Math.round(rounded / 1000) >= 1000) {
    return (rounded / 1000000).toFixed(1) + 'M';
  }
  if (rounded >= 1000) return Math.round(rounded / 1000) + 'k';
  return String(rounded);
}

function colorize(text, severity, opts) {
  if (!opts.color) return text;
  const code = severity === 'ok' ? ANSI.green
    : severity === 'warn' ? ANSI.yellow
      : severity === 'high' ? ANSI.orange
        : (opts.blinkCritical ? ANSI.blinkRed : ANSI.red);
  return code + text + ANSI.reset;
}

/**
 * Resolve every number the meter needs from one payload. Exported so the
 * status line hook can hand the same figures to the monitor without
 * recomputing them.
 *
 * @returns {{tokens, threshold, windowSize, usedPct, rawUsedPct, severity}|null}
 *          null when the host has not reported a usable context window yet
 */
function readMetrics(input, opts, env) {
  const cw = (input && input.context_window) || null;
  if (!cw) return null;

  // Everything downstream is a percentage of something; without at least one
  // real number to anchor on, drawing a reassuring empty bar would be worse
  // than drawing nothing.
  const hasTokens = numeric(cw.total_input_tokens) !== null ||
    (cw.current_usage && typeof cw.current_usage === 'object');
  const hasPct = numeric(cw.used_percentage) !== null ||
    numeric(cw.remaining_percentage) !== null;
  if (!hasTokens && !hasPct) return null;

  const size = windowSize(cw, opts.contextWindowFallback);
  const arms = compactionArms(size, opts, env || {});
  const tokens = contextTokens(cw, size);
  const usedPct = usedPctOf(tokens, arms.hard);

  return {
    tokens,
    threshold: arms.hard,
    earlyThreshold: arms.early,
    // Where the early arm sits along a bar scaled to the hard arm.
    earlyPct: usedPctOf(arms.early, arms.hard),
    windowSize: size,
    usedPct,
    rawUsedPct: rawUsedPct(cw),
    severity: severityFor(usedPct, opts.thresholds),
  };
}

/**
 * Render the complete meter segment: '█████░░░░░ 50% (156k)', colored, with
 * the critical emoji prefixed once past the top threshold. Returns '' when
 * there is nothing trustworthy to show, so callers can drop it from the line.
 */
function renderMeter(input, opts, env) {
  const metrics = readMetrics(input, opts, env || process.env);
  if (!metrics) return '';

  const parts = [renderBar(metrics.usedPct, opts, opts.showEarlyArm ? metrics.earlyPct : null)];
  if (opts.showPercent) parts.push(`${metrics.usedPct}%`);
  if (opts.showTokens && metrics.tokens > 0) parts.push(`(${formatTokens(metrics.tokens)})`);

  let text = parts.join(' ');
  if (metrics.severity === 'critical' && opts.criticalEmoji) {
    text = `${opts.criticalEmoji} ${text}`;
  }
  return colorize(text, metrics.severity, opts);
}

module.exports = {
  ANSI,
  MIN_COMPACT_WINDOW,
  OUTPUT_RESERVE_CAP,
  COMPACT_HEADROOM,
  PRECOMPUTE_FRACTION,
  numeric,
  compactionArms,
  windowSize,
  parseTokenAmount,
  resolveCompactionThreshold,
  contextTokens,
  usedPctOf,
  rawUsedPct,
  severityFor,
  renderBar,
  formatTokens,
  colorize,
  readMetrics,
  renderMeter,
};
