'use strict';
const assert = require('assert');
const { describe, it } = require('./harness');
const u = require('../lib/usage');
const { resolveConfig } = require('../lib/config');

const opts = resolveConfig({ file: { bar: { color: false } }, env: {} });
const NOW = 1738400000;

describe('formatDuration', () => {
  it('scales the unit to the magnitude', () => {
    assert.strictEqual(u.formatDuration(45000), '45s');
    assert.strictEqual(u.formatDuration(2700000), '45m');
    assert.strictEqual(u.formatDuration(7200000), '2h');
    assert.strictEqual(u.formatDuration(8100000), '2h15m');
    assert.strictEqual(u.formatDuration(93600000), '1d2h');
  });
  it('renders nothing for absent or negative input', () => {
    assert.strictEqual(u.formatDuration(null), '');
    assert.strictEqual(u.formatDuration(-5), '');
    assert.strictEqual(u.formatDuration('abc'), '');
  });
});

describe('formatCost', () => {
  it('shows two decimals normally', () => {
    assert.strictEqual(u.formatCost(0.01234), '$0.01');
    assert.strictEqual(u.formatCost(12.5), '$12.50');
    assert.strictEqual(u.formatCost(0), '$0.00');
  });
  it('shows a third decimal rather than rounding a real cost to zero', () => {
    assert.strictEqual(u.formatCost(0.004), '$0.004');
  });
  it('renders nothing when the cost is unknown', () => {
    assert.strictEqual(u.formatCost(null), '');
    assert.strictEqual(u.formatCost(undefined), '');
  });
});

describe('formatResetIn', () => {
  it('scales the unit to the remaining time', () => {
    assert.strictEqual(u.formatResetIn(NOW + 1800, NOW), '30m');
    assert.strictEqual(u.formatResetIn(NOW + 7200, NOW), '2h');
    assert.strictEqual(u.formatResetIn(NOW + 259200, NOW), '3d');
  });
  it('says "now" once the window has rolled over', () => {
    assert.strictEqual(u.formatResetIn(NOW - 10, NOW), 'now');
  });
  it('never rounds a live window down to 0m', () => {
    assert.strictEqual(u.formatResetIn(NOW + 5, NOW), '1m');
  });
  it('renders nothing without a reset time', () => {
    assert.strictEqual(u.formatResetIn(null, NOW), '');
  });
});

describe('elapsedPct', () => {
  it('measures how far through a window we are', () => {
    assert.strictEqual(u.elapsedPct('five_hour', NOW + 2.5 * 3600, NOW), 50);
    assert.strictEqual(u.elapsedPct('seven_day', NOW + 3.5 * 86400, NOW), 50);
  });
  it('returns null for a reset time already in the past', () => {
    // The payload only refreshes on an API response, so stale data is common.
    // Clamping would read as "fully elapsed, you're fine" — a confident wrong
    // answer where the honest one is "unknown".
    assert.strictEqual(u.elapsedPct('five_hour', NOW - 3600, NOW), null);
  });
  it('returns null for a reset time further out than the window is long', () => {
    // Clamping this to zero elapsed would read as maximum alarm.
    assert.strictEqual(u.elapsedPct('five_hour', NOW + 9 * 3600, NOW), null);
  });
  it('returns null for an unknown window or a missing reset', () => {
    assert.strictEqual(u.elapsedPct('unknown', NOW + 100, NOW), null);
    assert.strictEqual(u.elapsedPct('five_hour', null, NOW), null);
  });
});

describe('paceDelta', () => {
  it('is positive when consumption is ahead of the clock', () => {
    assert.strictEqual(u.paceDelta('five_hour', 70, NOW + 2.5 * 3600, NOW), 20);
  });
  it('is negative when consumption is behind the clock', () => {
    assert.strictEqual(u.paceDelta('five_hour', 30, NOW + 2.5 * 3600, NOW), -20);
  });
  it('is null rather than a number when the window is unknowable', () => {
    assert.strictEqual(u.paceDelta('five_hour', 70, null, NOW), null);
    assert.strictEqual(u.paceDelta('five_hour', null, NOW + 100, NOW), null);
  });
});

describe('projectedPct', () => {
  it('projects consumption to the end of the window', () => {
    // 70% spent at the halfway mark projects to 140% of the allowance.
    assert.strictEqual(u.projectedPct('five_hour', 70, NOW + 2.5 * 3600, NOW), 140);
  });
  it('stays scale-correct where the raw delta collapses', () => {
    // Both of these are a +4 delta, but they mean very different things.
    const early = u.projectedPct('five_hour', 5, NOW + 4.95 * 3600, NOW);
    const late = u.projectedPct('five_hour', 99, NOW + 0.25 * 3600, NOW);
    assert.strictEqual(Math.round(early), 500);
    assert.strictEqual(Math.round(late), 104);
  });
  it('is null before any time has elapsed, rather than dividing by zero', () => {
    assert.strictEqual(u.projectedPct('five_hour', 5, NOW + 5 * 3600, NOW), null);
  });
});

describe('isRunningHot', () => {
  const opts = resolveConfig({ file: {}, env: {} });
  const hot = (used, secsLeft) => u.isRunningHot('five_hour', used, NOW + secsLeft, NOW, opts);

  it('fires when well past halfway and clearly ahead of the clock', () => {
    assert.strictEqual(hot(62, 3 * 3600), true);
  });
  it('stays quiet below half consumed, where slowing down still fixes it', () => {
    assert.strictEqual(hot(30, 4 * 3600), false);
  });
  it('stays quiet in the opening stretch, where the estimate is noise', () => {
    // Consumption over near-zero elapsed time always looks alarming.
    assert.strictEqual(hot(60, 5 * 3600 - 2), false);
  });
  it('stays quiet once the allowance is spent — there is no pace left to run', () => {
    assert.strictEqual(hot(100, 900), false);
  });
  it('stays quiet for a lead too small to act on', () => {
    assert.strictEqual(hot(55, 2.4 * 3600), false);
  });
  it('stays quiet when the window is unknowable', () => {
    assert.strictEqual(hot(80, -3600), false);
    assert.strictEqual(hot(80, 9 * 3600), false);
  });
});

describe('renderLimits', () => {
  const payload = {
    rate_limits: {
      five_hour: { used_percentage: 23.5, resets_at: NOW + 7200 },
      seven_day: { used_percentage: 41.2, resets_at: NOW + 259200 },
    },
  };

  it('shows both windows with the time until each resets', () => {
    assert.strictEqual(u.renderLimits(payload, opts, NOW), '5h 24% (2h)  7d 41% (3d)');
  });

  it('can show the reset as a wall-clock time instead of a countdown', () => {
    const clock = resolveConfig({ file: { bar: { color: false }, usage: { resetFormat: 'clock' } }, env: {} });
    const rendered = u.renderLimits(payload, clock, NOW);
    assert.ok(/\d(am|pm)\)/.test(rendered), rendered);
  });

  it('narrows the countdown to the actionable moments when set to auto', () => {
    const auto = resolveConfig({ file: { bar: { color: false }, usage: { showReset: 'auto' } }, env: {} });
    assert.strictEqual(u.renderLimits(payload, auto, NOW), '5h 24%  7d 41%');
  });

  it('renders nothing at all when rate limits are absent', () => {
    // The normal state before the first API response, and for non-subscribers.
    assert.strictEqual(u.renderLimits({}, opts, NOW), '');
    assert.strictEqual(u.renderLimits({ rate_limits: null }, opts, NOW), '');
  });

  it('renders whichever window is present when the other is missing', () => {
    const partial = { rate_limits: { seven_day: payload.rate_limits.seven_day } };
    assert.strictEqual(u.renderLimits(partial, opts, NOW), '7d 41% (3d)');
  });

  it('omits a window whose percentage is missing rather than showing 0%', () => {
    const broken = { rate_limits: { five_hour: { resets_at: NOW + 100 } } };
    assert.strictEqual(u.renderLimits(broken, opts, NOW), '');
  });

  it('honours the per-window switches', () => {
    const only5h = resolveConfig({ file: { bar: { color: false }, usage: { showSevenDay: false } }, env: {} });
    assert.strictEqual(u.renderLimits(payload, only5h, NOW), '5h 24% (2h)');
  });

  it('suppresses the countdown entirely when told to', () => {
    const never = resolveConfig({ file: { bar: { color: false }, usage: { showReset: false } }, env: {} });
    // Still marked as running hot — only the countdown is suppressed.
    const hot = { rate_limits: { five_hour: { used_percentage: 95, resets_at: NOW + 3600 } } };
    assert.strictEqual(u.renderLimits(hot, never, NOW), '5h 95%\u21E1');
  });

  it('marks a window running ahead of its clock', () => {
    const hot = { rate_limits: { five_hour: { used_percentage: 62, resets_at: NOW + 3 * 3600 } } };
    assert.strictEqual(u.renderLimits(hot, opts, NOW), '5h 62%\u21E1 (3h)');
  });

  it('shows the countdown once the number is worth acting on', () => {
    const near = { rate_limits: { five_hour: { used_percentage: 88, resets_at: NOW + 2 * 3600 } } };
    assert.strictEqual(u.renderLimits(near, opts, NOW), '5h 88%\u21E1 (2h)');
  });

  it('reports a spent allowance as spent, never as on pace', () => {
    // The old signed delta rendered this as "5h 100% 0" — a naked zero next to
    // an exhausted limit, reading as though everything were fine.
    const spent = { rate_limits: { five_hour: { used_percentage: 100, resets_at: NOW + 900 } } };
    assert.strictEqual(u.renderLimits(spent, opts, NOW), '5h 100% (15m)');
  });

  it('does not invent a pace mark from stale or skewed data', () => {
    const stale = { rate_limits: { five_hour: { used_percentage: 92, resets_at: NOW - 3600 } } };
    const skewed = { rate_limits: { five_hour: { used_percentage: 80, resets_at: NOW + 9 * 3600 } } };
    assert.strictEqual(u.renderLimits(stale, opts, NOW).indexOf('\u21E1'), -1);
    assert.strictEqual(u.renderLimits(skewed, opts, NOW).indexOf('\u21E1'), -1);
  });

  it('shows the projected figure instead of the mark in verbose mode', () => {
    const verbose = resolveConfig({ file: { bar: { color: false }, usage: { detail: 'verbose', showSevenDay: false } }, env: {} });
    const hot = { rate_limits: { five_hour: { used_percentage: 62, resets_at: NOW + 3 * 3600 } } };
    assert.strictEqual(u.renderLimits(hot, verbose, NOW), '5h 62% →155% (3h)');
  });

  it('colours by the rate-limit bands, not the context bands', () => {
    const coloured = resolveConfig({ file: {}, env: {} });
    const hot = { rate_limits: { five_hour: { used_percentage: 95, resets_at: NOW + 100 } } };
    // 95% is critical for a rate limit but merely "high" on the context scale.
    assert.ok(u.renderLimits(hot, coloured, NOW).indexOf('\x1b[5;31m') !== -1);
  });
});

describe('renderSession', () => {
  const payload = {
    cost: {
      total_cost_usd: 0.01234,
      total_duration_ms: 2700000,
      total_lines_added: 156,
      total_lines_removed: 23,
    },
  };

  it('renders cost and elapsed time', () => {
    assert.strictEqual(u.renderSession(payload, opts), '$0.01 · 45m');
  });

  it('adds the line counts when asked', () => {
    const withLines = resolveConfig({ file: { bar: { color: false }, usage: { showLines: true } }, env: {} });
    assert.strictEqual(u.renderSession(payload, withLines), '$0.01 · 45m · +156/-23');
  });

  it('omits line counts that are both zero', () => {
    const withLines = resolveConfig({ file: { bar: { color: false }, usage: { showLines: true } }, env: {} });
    const quiet = { cost: { total_cost_usd: 1, total_duration_ms: 1000, total_lines_added: 0, total_lines_removed: 0 } };
    assert.strictEqual(u.renderSession(quiet, withLines), '$1.00 · 1s');
  });

  it('renders nothing when the cost block is absent', () => {
    assert.strictEqual(u.renderSession({}, opts), '');
  });
});

describe('usage segments in the status line', () => {
  const { renderStatusline } = require('../lib/statusline');
  const payload = {
    model: { display_name: 'Claude Opus 5' },
    workspace: { current_dir: '/home/frank/ctxbar' },
    cost: { total_cost_usd: 0.5, total_duration_ms: 2700000 },
    rate_limits: { seven_day: { used_percentage: 41, resets_at: NOW + 259200 } },
  };

  it('composes them alongside the other segments', () => {
    const cfg = resolveConfig({ file: { bar: { color: false }, segments: ['model', 'session', 'limits'] }, env: {} });
    assert.strictEqual(
      renderStatusline(payload, cfg, { now: NOW, env: {} }),
      'Opus 5 │ $0.50 · 45m │ 7d 41% (3d)'
    );
  });

  it('drops an empty usage segment without leaving a dangling separator', () => {
    const cfg = resolveConfig({ file: { bar: { color: false }, segments: ['model', 'limits'] }, env: {} });
    assert.strictEqual(renderStatusline({ model: { display_name: 'Opus 5' } }, cfg, { now: NOW, env: {} }), 'Opus 5');
  });
});
