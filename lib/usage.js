'use strict';
// Session and rate-limit segments. Pure formatting over the payload's `cost`
// and `rate_limits` blocks.
//
// `cost` is always present. `rate_limits` appears only for Claude.ai
// subscribers and only after the first API response, and each window can be
// absent on its own — so every reader here treats missing data as "render
// nothing" rather than "render a zero", which would read as "no usage" when
// the truth is "not known yet".

const { severityFor, colorize, numeric } = require('./meter');

const MINUTE = 60;
const HOUR = 3600;
const DAY = 86400;

/** Window lengths in seconds, used to work out how far through one we are. */
const WINDOW_SECONDS = Object.freeze({ five_hour: 5 * HOUR, seven_day: 7 * DAY });

// Both limits restart whole at a reset instant rather than decaying, so "how
// far through the window are we" is a real quantity. What is *not* real is the
// size of the gap between consumption and elapsed time: at 20% elapsed a
// 10-point lead means running out two and a half hours early, at 80% elapsed
// the same 10 points means eighteen minutes. The number is not proportional to
// anything anyone acts on, and its range shrinks toward zero exactly as the
// situation becomes most certain. So the direction is shown and the magnitude
// is not.
// ⇡ is what the one tool built entirely around this concept uses for it, so
// it is the mark most likely to already mean "running ahead" to a reader.
const PACE_GLYPH = '\u21E1';        // ⇡
const PACE_MIN_DELTA = 10;          // points ahead before it is worth saying
const PACE_MIN_ELAPSED = 15;        // % elapsed; below this it is one sample over noise

/** 45000 -> '45s'; 2_700_000 -> '45m'; 8_100_000 -> '2h15m'. */
function formatDuration(ms) {
  const total = numeric(ms);
  if (total === null || total < 0) return '';
  const seconds = Math.floor(total / 1000);
  if (seconds < MINUTE) return `${seconds}s`;
  if (seconds < HOUR) return `${Math.floor(seconds / MINUTE)}m`;

  const hours = Math.floor(seconds / HOUR);
  const minutes = Math.floor((seconds % HOUR) / MINUTE);
  if (hours < 24) return minutes ? `${hours}h${minutes}m` : `${hours}h`;
  return `${Math.floor(hours / 24)}d${hours % 24}h`;
}

/** Cost to two decimals, or three when it would otherwise round to nothing. */
function formatCost(usd) {
  const n = numeric(usd);
  if (n === null || n < 0) return '';
  if (n > 0 && n < 0.01) return `$${n.toFixed(3)}`;
  return `$${n.toFixed(2)}`;
}

/**
 * The wall-clock time a window resets: '3:45pm', or 'Mon 8am' when it is
 * further out than today. Answers "when" literally, which is how the host's
 * own rate-limit message phrases it.
 */
function formatResetAt(resetsAt, now) {
  const at = numeric(resetsAt);
  if (at === null) return '';
  const date = new Date(at * 1000);
  if (isNaN(date.getTime())) return '';

  let hours = date.getHours();
  const suffix = hours < 12 ? 'am' : 'pm';
  hours = hours % 12 || 12;
  const minutes = date.getMinutes();
  const clock = minutes ? `${hours}:${String(minutes).padStart(2, '0')}${suffix}` : `${hours}${suffix}`;

  const nowSec = numeric(now) !== null ? numeric(now) : Math.floor(Date.now() / 1000);
  if (at - nowSec < DAY && new Date(nowSec * 1000).getDay() === date.getDay()) return clock;

  const day = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][date.getDay()];
  return `${day} ${clock}`;
}

/** How long until a window resets: '3d', '2h', '18m', or 'now'. */
function formatResetIn(resetsAt, now) {
  const at = numeric(resetsAt);
  if (at === null) return '';
  const nowSec = numeric(now) !== null ? numeric(now) : Math.floor(Date.now() / 1000);
  const left = at - nowSec;
  if (left <= 0) return 'now';
  if (left < HOUR) return `${Math.max(1, Math.round(left / MINUTE))}m`;
  if (left < DAY) return `${Math.round(left / HOUR)}h`;
  return `${Math.round(left / DAY)}d`;
}

/**
 * How far through the window we are, by wall clock, as a percentage.
 *
 * Pairing this with consumption is what turns a raw number into a judgement:
 * 60% of the weekly limit is comfortable on day five and alarming on day two.
 */
function elapsedPct(windowKey, resetsAt, now) {
  const span = WINDOW_SECONDS[windowKey];
  const at = numeric(resetsAt);
  if (!span || at === null) return null;
  const nowSec = numeric(now) !== null ? numeric(now) : Math.floor(Date.now() / 1000);
  const left = at - nowSec;

  // Out of range means the data is stale or the clock is skewed — the payload
  // only refreshes on an API response, so a reset time in the past is common.
  // Clamping would turn both cases into a confident answer: a past reset reads
  // as "fully elapsed, you're fine", and an impossibly distant one reads as
  // "just started, maximum alarm". Neither is knowable, so say so.
  if (left < 0 || left > span) return null;
  return ((span - left) / span) * 100;
}

/**
 * Points of consumption ahead of elapsed time, or null when unknowable.
 * Positive means on course to exhaust the window before it resets.
 */
function paceDelta(windowKey, used, resetsAt, now) {
  const elapsed = elapsedPct(windowKey, resetsAt, now);
  const usedPct = numeric(used);
  if (elapsed === null || usedPct === null) return null;
  return usedPct - elapsed;
}

/**
 * Consumption projected to the end of the window, as a percentage of the
 * allowance. Scale-correct where the raw delta is not: 117 means "you will
 * finish the window having wanted 117% of it".
 */
function projectedPct(windowKey, used, resetsAt, now) {
  const elapsed = elapsedPct(windowKey, resetsAt, now);
  const usedPct = numeric(used);
  if (elapsed === null || usedPct === null || elapsed <= 0) return null;
  return (usedPct / elapsed) * 100;
}

/**
 * Whether to mark this window as running hot.
 *
 * Three guards, each removing a class of false alarm: nothing is said below
 * half consumed, because being ahead of pace at 20% is fixed by simply
 * slowing down; nothing is said in the opening stretch of a window, where
 * consumption divided by near-zero elapsed time always looks alarming; and
 * nothing is said once the limit is spent, because there is no longer a pace
 * to run ahead of — only a reset to wait for.
 */
function isRunningHot(windowKey, used, resetsAt, now, opts) {
  const usedPct = numeric(used);
  if (usedPct === null || usedPct >= 100) return false;
  if (usedPct < opts.limitThresholds.ok) return false;

  const elapsed = elapsedPct(windowKey, resetsAt, now);
  if (elapsed === null || elapsed < PACE_MIN_ELAPSED) return false;

  return (usedPct - elapsed) >= PACE_MIN_DELTA;
}

/** Resolve a tri-state switch against a condition that decides the 'auto' case. */
function resolveSwitch(setting, auto) {
  if (setting === true || setting === false) return setting;
  return auto;
}

/**
 * One window. Quiet by default and growing only where there is something to
 * say: '5h 32%' calm, '5h 62%▲' running hot, '5h 88%▲ ↻2h' near the limit.
 *
 * The badge binds to the number it qualifies rather than floating as another
 * space-separated token, so each window stays one visual chunk and the
 * separator between windows has only one job.
 */
function renderWindow(label, windowKey, data, opts, now) {
  if (!data || typeof data !== 'object') return '';
  const used = numeric(data.used_percentage);
  if (used === null) return '';

  const rounded = Math.round(used);
  const spent = used >= 100;
  const hot = isRunningHot(windowKey, used, data.resets_at, now, opts);

  let head = `${label} ${rounded}%`;

  if (opts.usage.detail === 'verbose') {
    // A reference view can afford the scale-correct number the compact view
    // cannot fit, and reads correctly when spent where a raw delta does not.
    const projected = projectedPct(windowKey, used, data.resets_at, now);
    if (!spent && projected !== null && projected > 100) head += ` \u2192${Math.round(projected)}%`;
  } else if (hot) {
    head += PACE_GLYPH;
  }

  const pieces = [head];

  // Once the allowance is spent the only useful fact left is when it comes
  // back, so the countdown stops being optional.
  const showReset = resolveSwitch(
    opts.usage.showReset,
    spent || used >= opts.limitThresholds.warn
  );
  if (showReset) {
    const reset = opts.usage.resetFormat === 'clock'
      ? formatResetAt(data.resets_at, now)
      : formatResetIn(data.resets_at, now);
    // Parenthesised rather than glyph-prefixed: the obvious ↻ already means
    // "compaction count" in the most widely installed status line, and no
    // reset glyph has enough currency to be worth teaching. Parentheses are
    // what most tools here use, and they need no key at all.
    if (reset) pieces.push(`(${reset})`);
  }

  return colorize(pieces.join(' '), severityFor(used, opts.limitThresholds), opts);
}

/**
 * The rate-limit segment: '5h 24% · 7d 41%'. Empty when the payload carries no
 * rate limits, which is the normal state before the first API response and for
 * anyone not on a Claude.ai subscription.
 */
function renderLimits(input, opts, now) {
  const limits = input && input.rate_limits;
  if (!limits || typeof limits !== 'object') return '';

  const parts = [];
  if (opts.usage.showFiveHour) {
    const p = renderWindow('5h', 'five_hour', limits.five_hour, opts, now);
    if (p) parts.push(p);
  }
  if (opts.usage.showSevenDay) {
    const p = renderWindow('7d', 'seven_day', limits.seven_day, opts, now);
    if (p) parts.push(p);
  }
  // Two spaces, not the ' · ' used inside the session segment. Every tool in
  // this space reserves the middle dot for items *within* a group and marks
  // the boundary *between* groups more strongly; using it here would invert a
  // hierarchy readers already hold.
  return parts.join('  ');
}

/**
 * The session segment: '$0.12 · 45m · +156/-23'. Cost is Claude Code's own
 * client-side estimate and resets when /clear starts a new session.
 */
function renderSession(input, opts) {
  const cost = (input && input.cost) || null;
  if (!cost || typeof cost !== 'object') return '';

  const parts = [];
  if (opts.usage.showCost) {
    const c = formatCost(cost.total_cost_usd);
    if (c) parts.push(c);
  }
  if (opts.usage.showDuration) {
    const d = formatDuration(cost.total_duration_ms);
    if (d) parts.push(d);
  }
  if (opts.usage.showLines) {
    const added = numeric(cost.total_lines_added) || 0;
    const removed = numeric(cost.total_lines_removed) || 0;
    if (added || removed) parts.push(`+${added}/-${removed}`);
  }
  return parts.join(' · ');
}

module.exports = {
  WINDOW_SECONDS,
  formatDuration,
  formatCost,
  formatResetIn,
  formatResetAt,
  elapsedPct,
  paceDelta,
  projectedPct,
  isRunningHot,
  resolveSwitch,
  PACE_GLYPH,
  PACE_MIN_DELTA,
  PACE_MIN_ELAPSED,
  renderWindow,
  renderLimits,
  renderSession,
};
