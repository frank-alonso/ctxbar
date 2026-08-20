'use strict';
const assert = require('assert');
const { describe, it } = require('./harness');
const m = require('../lib/meter');
const { resolveConfig } = require('../lib/config');

const opts = resolveConfig({ file: {}, env: {} });
/** A payload with explicit token counts — the path the meter prefers. */
const withTokens = (tokens, size) => ({
  context_window: { total_input_tokens: tokens, context_window_size: size || 1000000 },
});

describe('parseTokenAmount', () => {
  it('reads a plain token count', () => {
    assert.strictEqual(m.parseTokenAmount('200000'), 200000);
    assert.strictEqual(m.parseTokenAmount(967000), 967000);
  });
  it('reads the k and M suffixes in either case', () => {
    assert.strictEqual(m.parseTokenAmount('500k'), 500000);
    assert.strictEqual(m.parseTokenAmount('500K'), 500000);
    assert.strictEqual(m.parseTokenAmount('1M'), 1000000);
    assert.strictEqual(m.parseTokenAmount('1.5m'), 1500000);
  });
  it('reads a bare 100-1000 as thousands, per the documented form', () => {
    assert.strictEqual(m.parseTokenAmount('200'), 200000);
    assert.strictEqual(m.parseTokenAmount(500), 500000);
    assert.strictEqual(m.parseTokenAmount('1000'), 1000000);
  });
  it('treats a number above 1000 as a literal count', () => {
    assert.strictEqual(m.parseTokenAmount('1001'), 1001);
  });
  it('rejects junk rather than parsing a numeric prefix', () => {
    // The old parseInt would read '500k' as 500 and pin the bar at 100%.
    assert.strictEqual(m.parseTokenAmount('1e5'), null);
    assert.strictEqual(m.parseTokenAmount('abc'), null);
    assert.strictEqual(m.parseTokenAmount('500 tokens'), null);
    assert.strictEqual(m.parseTokenAmount(''), null);
    assert.strictEqual(m.parseTokenAmount(null), null);
    assert.strictEqual(m.parseTokenAmount(undefined), null);
    assert.strictEqual(m.parseTokenAmount(0), null);
    assert.strictEqual(m.parseTokenAmount(-5), null);
    assert.strictEqual(m.parseTokenAmount(Infinity), null);
  });
});

describe('resolveCompactionThreshold', () => {
  it('defaults to the window, which is where compaction fires by default', () => {
    assert.strictEqual(m.resolveCompactionThreshold(1000000, opts, {}), 1000000);
    assert.strictEqual(m.resolveCompactionThreshold(200000, opts, {}), 200000);
  });
  it('honours the environment variable above everything else', () => {
    const configured = resolveConfig({ file: { bar: { autoCompactWindow: '900k' } }, env: {} });
    assert.strictEqual(
      m.resolveCompactionThreshold(1000000, configured, { CLAUDE_CODE_AUTO_COMPACT_WINDOW: '500000' }),
      500000
    );
  });
  it('falls back to the configured window when the environment is silent', () => {
    const configured = resolveConfig({ file: { bar: { autoCompactWindow: '967k' } }, env: {} });
    assert.strictEqual(m.resolveCompactionThreshold(1000000, configured, {}), 967000);
  });
  it('caps at the context window, as Claude Code does', () => {
    const configured = resolveConfig({ file: { bar: { autoCompactWindow: '5M' } }, env: {} });
    assert.strictEqual(m.resolveCompactionThreshold(200000, configured, {}), 200000);
  });
  it('ignores an unparseable environment value instead of collapsing the scale', () => {
    assert.strictEqual(
      m.resolveCompactionThreshold(1000000, opts, { CLAUDE_CODE_AUTO_COMPACT_WINDOW: '1e5' }),
      1000000
    );
  });
});

describe('contextTokens', () => {
  it('prefers the host\'s pre-summed total', () => {
    assert.strictEqual(m.contextTokens({ total_input_tokens: 9999, current_usage: { input_tokens: 1 } }), 9999);
  });
  it('sums the input buckets when no pre-summed total is given', () => {
    assert.strictEqual(m.contextTokens({
      current_usage: {
        input_tokens: 100,
        cache_creation_input_tokens: 200,
        cache_read_input_tokens: 300,
        output_tokens: 400,
      },
    }), 600);
  });
  it('excludes output tokens, matching how the host computes its percentage', () => {
    assert.strictEqual(m.contextTokens({ current_usage: { input_tokens: 100, output_tokens: 900 } }), 100);
  });
  it('reconstructs a count from the percentage when usage is null', () => {
    // current_usage is null before the first API call and again after /compact.
    assert.strictEqual(m.contextTokens({ current_usage: null, used_percentage: 25 }, 1000000), 250000);
    assert.strictEqual(m.contextTokens({ remaining_percentage: 75 }, 1000000), 250000);
  });
  it('returns 0 when the host has reported nothing usable', () => {
    assert.strictEqual(m.contextTokens({}, 1000000), 0);
    assert.strictEqual(m.contextTokens(null, 1000000), 0);
  });
});

describe('usedPctOf', () => {
  it('measures against the compaction threshold, not the window', () => {
    assert.strictEqual(m.usedPctOf(500000, 1000000), 50);
    // Same tokens, a threshold the user lowered — correctly reads as fuller.
    assert.strictEqual(m.usedPctOf(500000, 600000), 83);
  });
  it('reads 100 exactly at the threshold', () => {
    assert.strictEqual(m.usedPctOf(967000, 967000), 100);
  });
  it('clamps past the threshold rather than exceeding 100', () => {
    assert.strictEqual(m.usedPctOf(2000000, 1000000), 100);
  });
  it('degrades to 0 on nonsense instead of NaN', () => {
    assert.strictEqual(m.usedPctOf(NaN, 1000000), 0);
    assert.strictEqual(m.usedPctOf(500, 0), 0);
    assert.strictEqual(m.usedPctOf(500, undefined), 0);
  });
});

describe('renderBar', () => {
  it('draws the configured width at every level', () => {
    for (const pct of [0, 50, 100, -20, 500, NaN]) {
      assert.strictEqual(m.renderBar(pct, opts).length, 10);
    }
  });
  it('fills proportionally', () => {
    assert.strictEqual(m.renderBar(0, opts), '░░░░░░░░░░');
    assert.strictEqual(m.renderBar(50, opts), '█████░░░░░');
    assert.strictEqual(m.renderBar(100, opts), '██████████');
  });
  it('only fills the last cell at a true 100%', () => {
    assert.strictEqual(m.renderBar(99, opts), '█████████░');
  });
  it('draws an empty bar rather than no bar for a non-numeric percent', () => {
    assert.strictEqual(m.renderBar(NaN, opts), '░░░░░░░░░░');
  });
  it('honours a custom width and characters', () => {
    const wide = resolveConfig({ file: { bar: { width: 20, filledChar: '=', emptyChar: '-' } }, env: {} });
    assert.strictEqual(m.renderBar(50, wide), '==========----------');
  });
});

describe('severityFor', () => {
  const t = opts.thresholds;
  it('classifies each band at its boundary', () => {
    assert.strictEqual(m.severityFor(49, t), 'ok');
    assert.strictEqual(m.severityFor(50, t), 'warn');
    assert.strictEqual(m.severityFor(64, t), 'warn');
    assert.strictEqual(m.severityFor(65, t), 'high');
    assert.strictEqual(m.severityFor(79, t), 'high');
    assert.strictEqual(m.severityFor(80, t), 'critical');
  });
});

describe('formatTokens', () => {
  it('formats each magnitude', () => {
    assert.strictEqual(m.formatTokens(999), '999');
    assert.strictEqual(m.formatTokens(1500), '2k');
    assert.strictEqual(m.formatTokens(156000), '156k');
    assert.strictEqual(m.formatTokens(1500000), '1.5M');
  });
  it('promotes to M rather than printing 1000k', () => {
    assert.strictEqual(m.formatTokens(999700), '1.0M');
  });
  it('rounds before choosing a suffix', () => {
    // 999.5 rounds to 1000, which belongs in the k branch, not the bare one.
    assert.strictEqual(m.formatTokens(999.5), '1k');
  });
  it('returns 0 for nonsense rather than "InfinityM"', () => {
    assert.strictEqual(m.formatTokens(Infinity), '0');
    assert.strictEqual(m.formatTokens(-Infinity), '0');
    assert.strictEqual(m.formatTokens(NaN), '0');
    assert.strictEqual(m.formatTokens(0), '0');
    assert.strictEqual(m.formatTokens(-5), '0');
  });
});

describe('readMetrics', () => {
  it('returns null when the host reports no context window', () => {
    assert.strictEqual(m.readMetrics({}, opts, {}), null);
  });
  it('returns null when the window carries no usable number', () => {
    // Better to drop the segment than to draw a reassuring empty bar.
    assert.strictEqual(m.readMetrics({ context_window: {} }, opts, {}), null);
    assert.strictEqual(m.readMetrics({ context_window: { remaining_percentage: 'abc' } }, opts, {}), null);
  });
  it('reports tokens, threshold and percent together', () => {
    const r = m.readMetrics(withTokens(500000), opts, {});
    assert.strictEqual(r.tokens, 500000);
    assert.strictEqual(r.threshold, 1000000);
    assert.strictEqual(r.usedPct, 50);
  });
  it('keeps the raw percentage distinct from the compaction-relative one', () => {
    const payload = {
      context_window: {
        total_input_tokens: 500000,
        context_window_size: 1000000,
        used_percentage: 50,
      },
    };
    const lowered = resolveConfig({ file: { bar: { autoCompactWindow: '600k' } }, env: {} });
    const r = m.readMetrics(payload, lowered, {});
    assert.strictEqual(r.rawUsedPct, 50);   // what /context reports
    assert.strictEqual(r.usedPct, 83);      // how close compaction actually is
  });
});

describe('renderMeter', () => {
  it('returns empty when there is nothing trustworthy to draw', () => {
    assert.strictEqual(m.renderMeter({}, opts, {}), '');
    assert.strictEqual(m.renderMeter({ context_window: { remaining_percentage: true } }, opts, {}), '');
  });
  it('colours by severity', () => {
    assert.ok(m.renderMeter(withTokens(100000), opts, {}).startsWith(m.ANSI.green));
    assert.ok(m.renderMeter(withTokens(550000), opts, {}).startsWith(m.ANSI.yellow));
    assert.ok(m.renderMeter(withTokens(700000), opts, {}).startsWith(m.ANSI.orange));
    assert.ok(m.renderMeter(withTokens(900000), opts, {}).startsWith(m.ANSI.blinkRed));
  });
  it('flags only the critical band with the emoji', () => {
    assert.ok(m.renderMeter(withTokens(900000), opts, {}).indexOf('\u{1F480}') !== -1);
    assert.strictEqual(m.renderMeter(withTokens(100000), opts, {}).indexOf('\u{1F480}'), -1);
  });
  it('emits no escape codes when colour is off', () => {
    const plain = resolveConfig({ file: { bar: { color: false } }, env: {} });
    assert.strictEqual(m.renderMeter(withTokens(400000), plain, {}).indexOf('\x1b'), -1);
  });
  it('honours NO_COLOR', () => {
    const plain = resolveConfig({ file: {}, env: { NO_COLOR: '1' } });
    assert.strictEqual(m.renderMeter(withTokens(400000), plain, {}).indexOf('\x1b'), -1);
  });
  it('appends the token count only when asked', () => {
    assert.strictEqual(m.renderMeter(withTokens(156000), opts, {}).indexOf('156k'), -1);
    const tokens = resolveConfig({ file: { bar: { showTokens: true } }, env: {} });
    assert.ok(m.renderMeter(withTokens(156000), tokens, {}).indexOf('(156k)') !== -1);
  });
  it('tracks a lowered compaction window', () => {
    const early = m.renderMeter(withTokens(500000), opts, { CLAUDE_CODE_AUTO_COMPACT_WINDOW: '600000' });
    const normal = m.renderMeter(withTokens(500000), opts, {});
    assert.notStrictEqual(early, normal);
    assert.ok(early.indexOf('83%') !== -1);
    assert.ok(normal.indexOf('50%') !== -1);
  });
});
