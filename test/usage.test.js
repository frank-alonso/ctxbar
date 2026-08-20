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

describe('paceDelta', () => {
  it('reports overspending as a positive delta', () => {
    // Half the 5-hour window left, so 50% elapsed; 70% consumed is +20.
    assert.strictEqual(u.paceDelta('five_hour', 70, NOW + 2.5 * 3600, NOW), '+20');
  });
  it('reports underspending as a negative delta', () => {
    assert.strictEqual(u.paceDelta('five_hour', 30, NOW + 2.5 * 3600, NOW), '-20');
  });
  it('reports exactly on pace as zero', () => {
    assert.strictEqual(u.paceDelta('seven_day', 50, NOW + 3.5 * 86400, NOW), '0');
  });
  it('renders nothing without a reset time or a usage figure', () => {
    assert.strictEqual(u.paceDelta('five_hour', 70, null, NOW), '');
    assert.strictEqual(u.paceDelta('five_hour', null, NOW + 100, NOW), '');
    assert.strictEqual(u.paceDelta('unknown_window', 70, NOW + 100, NOW), '');
  });
});

describe('renderLimits', () => {
  const payload = {
    rate_limits: {
      five_hour: { used_percentage: 23.5, resets_at: NOW + 7200 },
      seven_day: { used_percentage: 41.2, resets_at: NOW + 259200 },
    },
  };

  it('renders both windows with their reset countdowns', () => {
    assert.strictEqual(u.renderLimits(payload, opts, NOW), '5h 24% ↻2h · 7d 41% ↻3d');
  });

  it('renders nothing at all when rate limits are absent', () => {
    // The normal state before the first API response, and for non-subscribers.
    assert.strictEqual(u.renderLimits({}, opts, NOW), '');
    assert.strictEqual(u.renderLimits({ rate_limits: null }, opts, NOW), '');
  });

  it('renders whichever window is present when the other is missing', () => {
    const partial = { rate_limits: { seven_day: payload.rate_limits.seven_day } };
    assert.strictEqual(u.renderLimits(partial, opts, NOW), '7d 41% ↻3d');
  });

  it('omits a window whose percentage is missing rather than showing 0%', () => {
    const broken = { rate_limits: { five_hour: { resets_at: NOW + 100 } } };
    assert.strictEqual(u.renderLimits(broken, opts, NOW), '');
  });

  it('honours the per-window switches', () => {
    const only5h = resolveConfig({ file: { bar: { color: false }, usage: { showSevenDay: false, showReset: false } }, env: {} });
    assert.strictEqual(u.renderLimits(payload, only5h, NOW), '5h 24%');
  });

  it('adds the pace delta when asked', () => {
    const paced = resolveConfig({ file: { bar: { color: false }, usage: { showPace: true, showReset: false, showSevenDay: false } }, env: {} });
    // 2h left of 5h means 60% elapsed against 24% used — comfortably behind.
    assert.strictEqual(u.renderLimits(payload, paced, NOW), '5h 24% -36');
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
      'Opus 5 │ $0.50 · 45m │ 7d 41% ↻3d'
    );
  });

  it('drops an empty usage segment without leaving a dangling separator', () => {
    const cfg = resolveConfig({ file: { bar: { color: false }, segments: ['model', 'limits'] }, env: {} });
    assert.strictEqual(renderStatusline({ model: { display_name: 'Opus 5' } }, cfg, { now: NOW, env: {} }), 'Opus 5');
  });
});
