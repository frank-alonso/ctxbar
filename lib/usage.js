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
  const left = Math.max(0, Math.min(span, at - nowSec));
  return ((span - left) / span) * 100;
}

/**
 * Consumption against elapsed time, as '+12' (ahead of pace, will run out
 * early) or '-8' (comfortable). Returns '' when the reset time is unknown.
 */
function paceDelta(windowKey, used, resetsAt, now) {
  const elapsed = elapsedPct(windowKey, resetsAt, now);
  const usedPct = numeric(used);
  if (elapsed === null || usedPct === null) return '';
  const delta = Math.round(usedPct - elapsed);
  if (delta === 0) return '0';
  return delta > 0 ? `+${delta}` : String(delta);
}

/** One window: '5h 24%', optionally with reset countdown and pace. */
function renderWindow(label, windowKey, data, opts, now) {
  if (!data || typeof data !== 'object') return '';
  const used = numeric(data.used_percentage);
  if (used === null) return '';

  const pieces = [`${label} ${Math.round(used)}%`];

  if (opts.usage.showPace) {
    const pace = paceDelta(windowKey, used, data.resets_at, now);
    if (pace) pieces.push(pace);
  }
  if (opts.usage.showReset) {
    const reset = formatResetIn(data.resets_at, now);
    if (reset) pieces.push(`↻${reset}`);
  }

  const text = pieces.join(' ');
  return colorize(text, severityFor(used, opts.limitThresholds), opts);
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
  return parts.join(' · ');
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
  elapsedPct,
  paceDelta,
  renderWindow,
  renderLimits,
  renderSession,
};
