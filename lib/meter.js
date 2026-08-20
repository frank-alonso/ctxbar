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

/**
 * The autocompact buffer, as a percentage of the window.
 *
 * Claude Code holds back a slice of the context window to run autocompact in.
 * That reserve is unusable for your work, so a meter drawn straight from
 * `remaining_percentage` reads as "you have room" when you do not. When
 * CLAUDE_CODE_AUTO_COMPACT_WINDOW names an explicit token count, derive the
 * buffer from it; otherwise fall back to the configured default (~16.5%).
 *
 * @param {number} totalTokens - the context window size in tokens
 * @param {string|number|undefined} autoCompactWindow - raw env value, if any
 * @param {number} fallbackPct - configured default
 * @returns {number} buffer as a percentage in [0, 100]
 */
function resolveBufferPct(totalTokens, autoCompactWindow, fallbackPct) {
  const acw = parseInt(autoCompactWindow || '0', 10);
  const total = Number(totalTokens);
  if (acw > 0 && Number.isFinite(total) && total > 0) {
    return Math.min(100, Math.max(0, (1 - acw / total) * 100));
  }
  return Math.min(100, Math.max(0, Number(fallbackPct) || 0));
}

/**
 * Rescale raw remaining-percentage onto the usable range.
 *
 * Returns used-percent of *usable* context, so 0 is an empty session and 100
 * is the instant autocompact fires — which is the number worth watching.
 *
 * @param {number} remainingPct - context_window.remaining_percentage
 * @param {number} bufferPct - from resolveBufferPct()
 * @returns {number} integer 0-100
 */
function normalizeUsedPct(remainingPct, bufferPct) {
  const remaining = Number(remainingPct);
  if (!Number.isFinite(remaining)) return 0;
  const span = 100 - bufferPct;
  // A buffer of 100% leaves no usable context at all; report full rather than
  // dividing by zero.
  if (span <= 0) return 100;
  const usableRemaining = Math.max(0, ((remaining - bufferPct) / span) * 100);
  return Math.max(0, Math.min(100, Math.round(100 - usableRemaining)));
}

/** Raw used-percent, unnormalized — what Claude Code's own /context reports. */
function rawUsedPct(remainingPct) {
  const remaining = Number(remainingPct);
  if (!Number.isFinite(remaining)) return 0;
  return Math.max(0, Math.min(100, Math.round(100 - remaining)));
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

/** Draw the block bar. Filled cells floor toward the lower band — a bar only
 *  fills completely at a true 100%. */
function renderBar(usedPct, opts) {
  const width = opts.width;
  const clamped = Math.max(0, Math.min(100, usedPct));
  const filled = Math.min(width, Math.floor((clamped / 100) * width));
  return opts.filledChar.repeat(filled) + opts.emptyChar.repeat(width - filled);
}

/** 1234 -> '1k', 1_500_000 -> '1.5M'. Promotes to M when k-rounding would hit 1000. */
function formatTokens(tokens) {
  const n = Number(tokens) || 0;
  if (n >= 1000000 || Math.round(n / 1000) >= 1000) return (n / 1000000).toFixed(1) + 'M';
  if (n >= 1000) return Math.round(n / 1000) + 'k';
  return String(Math.round(n));
}

/**
 * Tokens currently occupying the context window.
 *
 * Input-only, deliberately: the host's own percentage is calculated from
 * input + cache-creation + cache-read and excludes output tokens, so adding
 * output here would print a figure that disagrees with /context.
 *
 * Prefers the host's pre-summed `total_input_tokens`, falling back to adding
 * up `current_usage` — which is null before the first API call of a session,
 * and again after /compact until the next one repopulates it.
 *
 * @param {object} contextWindow - the payload's context_window object
 * @returns {number} tokens, or 0 when the host hasn't reported any yet
 */
function contextTokens(contextWindow) {
  if (!contextWindow || typeof contextWindow !== 'object') return 0;
  const preSummed = Number(contextWindow.total_input_tokens);
  if (Number.isFinite(preSummed) && preSummed > 0) return preSummed;

  const usage = contextWindow.current_usage;
  if (!usage || typeof usage !== 'object') return 0;
  return (Number(usage.input_tokens) || 0) +
    (Number(usage.cache_creation_input_tokens) || 0) +
    (Number(usage.cache_read_input_tokens) || 0);
}

/**
 * The window size the host reports, or the configured fallback when it says
 * nothing. Only the buffer calculation depends on this, and only when an
 * explicit autocompact window is set — but getting it wrong there mis-scales
 * the whole bar, so it is worth resolving in one place.
 */
function windowSize(contextWindow, fallback) {
  const size = Number(contextWindow && contextWindow.context_window_size);
  if (Number.isFinite(size) && size > 0) return size;
  const fb = Number(fallback);
  return Number.isFinite(fb) && fb > 0 ? fb : 1000000;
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
 * Render the complete meter segment: '█████░░░░░ 50% (156k)', colored, with
 * the critical emoji prefixed once past the top threshold. Returns '' when
 * there is no percentage to show, so callers can filter it out of a line.
 *
 * @param {object} input - Claude Code statusline payload (or a subset)
 * @param {object} opts - resolved config (see lib/config.js)
 * @param {object} [env] - injectable for tests
 */
function renderMeter(input, opts, env) {
  const e = env || process.env;
  const cw = (input && input.context_window) || {};
  if (cw.remaining_percentage == null) return '';

  const bufferPct = resolveBufferPct(
    windowSize(cw, opts.contextWindowFallback),
    e.CLAUDE_CODE_AUTO_COMPACT_WINDOW,
    opts.autoCompactBufferPct
  );
  const used = normalizeUsedPct(cw.remaining_percentage, bufferPct);
  const severity = severityFor(used, opts.thresholds);

  const parts = [renderBar(used, opts)];
  if (opts.showPercent) parts.push(`${used}%`);
  if (opts.showTokens) {
    const total = contextTokens(cw);
    if (total > 0) parts.push(`(${formatTokens(total)})`);
  }

  let text = parts.join(' ');
  if (severity === 'critical' && opts.criticalEmoji) text = `${opts.criticalEmoji} ${text}`;
  return colorize(text, severity, opts);
}

module.exports = {
  ANSI,
  resolveBufferPct,
  normalizeUsedPct,
  rawUsedPct,
  severityFor,
  renderBar,
  formatTokens,
  contextTokens,
  windowSize,
  colorize,
  renderMeter,
};
