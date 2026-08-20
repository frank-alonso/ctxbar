'use strict';
const assert = require('assert');
const { describe, it } = require('./harness');
const m = require('../lib/meter');
const { resolveConfig } = require('../lib/config');

const opts = resolveConfig({ file: {}, env: {} });

describe('resolveBufferPct', () => {
  it('falls back to the configured default when no env override is set', () => {
    assert.strictEqual(m.resolveBufferPct(1000000, undefined, 16.5), 16.5);
  });
  it('derives the buffer from an explicit autocompact window', () => {
    // A 900k autocompact window in a 1M context reserves the last 10%.
    assert.ok(Math.abs(m.resolveBufferPct(1000000, '900000', 16.5) - 10) < 1e-9);
  });
  it('ignores a zero or unparseable env value', () => {
    assert.strictEqual(m.resolveBufferPct(1000000, '0', 16.5), 16.5);
    assert.strictEqual(m.resolveBufferPct(1000000, 'nonsense', 16.5), 16.5);
  });
  it('clamps to 0-100 even for an absurd window', () => {
    assert.strictEqual(m.resolveBufferPct(1000, '999999', 16.5), 0);
  });
});

describe('normalizeUsedPct', () => {
  it('reports an untouched session as empty', () => {
    assert.strictEqual(m.normalizeUsedPct(100, 16.5), 0);
  });
  it('reports full exactly when remaining reaches the buffer', () => {
    assert.strictEqual(m.normalizeUsedPct(16.5, 16.5), 100);
  });
  it('never reports past full once inside the buffer', () => {
    assert.strictEqual(m.normalizeUsedPct(5, 16.5), 100);
    assert.strictEqual(m.normalizeUsedPct(0, 16.5), 100);
  });
  it('rescales the midpoint of the usable range', () => {
    // Half of the usable 83.5 points remaining -> 50% used.
    assert.strictEqual(m.normalizeUsedPct(16.5 + 83.5 / 2, 16.5), 50);
  });
  it('is higher than the raw figure, which is the whole point', () => {
    assert.ok(m.normalizeUsedPct(40, 16.5) > m.rawUsedPct(40));
  });
  it('degrades to 0 rather than NaN on a missing percentage', () => {
    assert.strictEqual(m.normalizeUsedPct(undefined, 16.5), 0);
  });
  it('reports full rather than dividing by zero at a 100% buffer', () => {
    assert.strictEqual(m.normalizeUsedPct(50, 100), 100);
  });
});

describe('renderBar', () => {
  it('draws the configured width', () => {
    assert.strictEqual(m.renderBar(50, opts).length, 10);
    assert.strictEqual(m.renderBar(0, opts).length, 10);
    assert.strictEqual(m.renderBar(100, opts).length, 10);
  });
  it('fills proportionally', () => {
    assert.strictEqual(m.renderBar(0, opts), '░░░░░░░░░░');
    assert.strictEqual(m.renderBar(50, opts), '█████░░░░░');
    assert.strictEqual(m.renderBar(100, opts), '██████████');
  });
  it('only fills the last cell at a true 100%', () => {
    assert.strictEqual(m.renderBar(99, opts), '█████████░');
  });
  it('honours a custom width and characters', () => {
    const wide = resolveConfig({ file: { bar: { width: 20, filledChar: '=', emptyChar: '-' } }, env: {} });
    assert.strictEqual(m.renderBar(50, wide), '==========----------');
  });
  it('clamps out-of-range input instead of throwing', () => {
    assert.strictEqual(m.renderBar(-20, opts).length, 10);
    assert.strictEqual(m.renderBar(500, opts), '██████████');
  });
});

describe('severityFor', () => {
  const t = opts.thresholds;
  it('classifies each band', () => {
    assert.strictEqual(m.severityFor(0, t), 'ok');
    assert.strictEqual(m.severityFor(49, t), 'ok');
    assert.strictEqual(m.severityFor(50, t), 'warn');
    assert.strictEqual(m.severityFor(64, t), 'warn');
    assert.strictEqual(m.severityFor(65, t), 'high');
    assert.strictEqual(m.severityFor(79, t), 'high');
    assert.strictEqual(m.severityFor(80, t), 'critical');
    assert.strictEqual(m.severityFor(100, t), 'critical');
  });
});

describe('formatTokens', () => {
  it('formats each magnitude', () => {
    assert.strictEqual(m.formatTokens(0), '0');
    assert.strictEqual(m.formatTokens(999), '999');
    assert.strictEqual(m.formatTokens(1500), '2k');
    assert.strictEqual(m.formatTokens(156000), '156k');
    assert.strictEqual(m.formatTokens(1500000), '1.5M');
  });
  it('promotes to M rather than printing 1000k', () => {
    assert.strictEqual(m.formatTokens(999700), '1.0M');
  });
});

describe('contextTokens', () => {
  it('prefers the host\'s pre-summed total', () => {
    assert.strictEqual(m.contextTokens({
      total_input_tokens: 9999,
      current_usage: { input_tokens: 1 },
    }), 9999);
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
    const withOutput = m.contextTokens({ current_usage: { input_tokens: 100, output_tokens: 900 } });
    assert.strictEqual(withOutput, 100);
  });
  it('returns 0 when current_usage is null, as it is before the first call and after /compact', () => {
    assert.strictEqual(m.contextTokens({ current_usage: null }), 0);
    assert.strictEqual(m.contextTokens({}), 0);
    assert.strictEqual(m.contextTokens(null), 0);
  });
});

describe('windowSize', () => {
  it('uses the size the host reports', () => {
    assert.strictEqual(m.windowSize({ context_window_size: 200000 }, 1000000), 200000);
  });
  it('falls back when the host reports nothing', () => {
    assert.strictEqual(m.windowSize({}, 1000000), 1000000);
    assert.strictEqual(m.windowSize(null, 1000000), 1000000);
  });
  it('ignores a nonsensical size rather than dividing by it', () => {
    assert.strictEqual(m.windowSize({ context_window_size: 0 }, 1000000), 1000000);
    assert.strictEqual(m.windowSize({ context_window_size: -5 }, 1000000), 1000000);
  });
});

describe('renderMeter', () => {
  const payload = pct => ({ context_window: { remaining_percentage: pct, context_window_size: 1000000 } });

  it('returns empty when the host reports no context window', () => {
    assert.strictEqual(m.renderMeter({}, opts, {}), '');
    assert.strictEqual(m.renderMeter({ context_window: {} }, opts, {}), '');
  });
  it('colours by severity', () => {
    assert.ok(m.renderMeter(payload(90), opts, {}).startsWith(m.ANSI.green));
    assert.ok(m.renderMeter(payload(50), opts, {}).startsWith(m.ANSI.yellow));
    assert.ok(m.renderMeter(payload(40), opts, {}).startsWith(m.ANSI.orange));
    assert.ok(m.renderMeter(payload(25), opts, {}).startsWith(m.ANSI.blinkRed));
  });
  it('flags only the critical band with the emoji', () => {
    assert.ok(m.renderMeter(payload(25), opts, {}).indexOf('\u{1F480}') !== -1);
    assert.strictEqual(m.renderMeter(payload(90), opts, {}).indexOf('\u{1F480}'), -1);
  });
  it('emits no escape codes when colour is off', () => {
    const plain = resolveConfig({ file: { bar: { color: false } }, env: {} });
    assert.strictEqual(m.renderMeter(payload(40), plain, {}).indexOf('\x1b'), -1);
  });
  it('honours NO_COLOR', () => {
    const plain = resolveConfig({ file: {}, env: { NO_COLOR: '1' } });
    assert.strictEqual(m.renderMeter(payload(40), plain, {}).indexOf('\x1b'), -1);
  });
  it('appends the token count only when asked', () => {
    const withUsage = {
      context_window: {
        remaining_percentage: 60,
        context_window_size: 1000000,
        current_usage: { input_tokens: 156000 },
      },
    };
    assert.strictEqual(m.renderMeter(withUsage, opts, {}).indexOf('156k'), -1);
    const tokens = resolveConfig({ file: { bar: { showTokens: true } }, env: {} });
    assert.ok(m.renderMeter(withUsage, tokens, {}).indexOf('(156k)') !== -1);
  });
  it('reacts to CLAUDE_CODE_AUTO_COMPACT_WINDOW', () => {
    const early = m.renderMeter(payload(40), opts, { CLAUDE_CODE_AUTO_COMPACT_WINDOW: '700000' });
    const normal = m.renderMeter(payload(40), opts, {});
    assert.notStrictEqual(early, normal);
  });
});
