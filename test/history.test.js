'use strict';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { describe, it } = require('./harness');
const h = require('../lib/history');
const { formatEta } = require('../lib/meter');

const T = 1738400000;
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctxbar-hist-'));
/** Build a series of samples 45s apart, growing by `step` tokens each. */
const series = (n, start, step) => {
  let s = [];
  for (let i = 0; i < n; i++) s = h.appendSample(s, T + i * 45, start + i * step);
  return s;
};

describe('appendSample', () => {
  it('collapses samples that share a second instead of flushing the window', () => {
    // Repaints can burst; without this a burst would evict the whole history
    // and leave too short a span to measure anything.
    let s = h.appendSample([], T, 1000);
    s = h.appendSample(s, T, 2000);
    s = h.appendSample(s, T, 3000);
    assert.strictEqual(s.length, 1);
    assert.strictEqual(s[0][1], 3000);
  });

  it('caps the series so the file cannot grow without bound', () => {
    assert.strictEqual(series(200, 1000, 100).length, h.MAX_SAMPLES);
  });

  it('discards everything before a compaction', () => {
    // Averaging across the cliff would report a wildly negative rate.
    let s = series(5, 500000, 10000);
    s = h.appendSample(s, T + 500, 120000);
    assert.strictEqual(s.length, 1);
    assert.strictEqual(s[0][1], 120000);
  });

  it('keeps history through an ordinary dip that is not a compaction', () => {
    let s = series(5, 500000, 10000);
    const before = s.length;
    s = h.appendSample(s, T + 500, 535000);   // small decrease
    assert.strictEqual(s.length, before + 1);
  });
});

describe('burnRate', () => {
  it('refuses to report until the series spans enough time', () => {
    assert.strictEqual(h.burnRate([]), null);
    assert.strictEqual(h.burnRate([[T, 1000]]), null);
    assert.strictEqual(h.burnRate([[T, 1000], [T + 30, 2000]]), null);
  });

  it('reports tokens per second once the span is sufficient', () => {
    // 9000 tokens per 45s = 200/s.
    assert.strictEqual(h.burnRate(series(4, 180000, 9000)), 200);
  });

  it('returns null when the window is not filling', () => {
    assert.strictEqual(h.burnRate([[T, 5000], [T + 300, 5000]]), null);
    assert.strictEqual(h.burnRate([[T, 5000], [T + 300, 4000]]), null);
  });
});

describe('secondsUntil', () => {
  it('projects the time remaining at the current rate', () => {
    const s = series(4, 180000, 9000);          // 200 tokens/s
    assert.strictEqual(h.secondsUntil(s, 207000, 227000), 100);
  });

  it('reports zero once the threshold is already reached', () => {
    assert.strictEqual(h.secondsUntil(series(4, 180000, 9000), 970000, 967000), 0);
  });

  it('refuses rather than guessing when the rate is unknown', () => {
    assert.strictEqual(h.secondsUntil([[T, 1000]], 1000, 500000), null);
  });
});

describe('formatEta', () => {
  const opts = { etaHorizonSeconds: 4 * 3600 };
  it('scales the unit to the magnitude', () => {
    assert.strictEqual(formatEta(30, opts), '~1m');
    assert.strictEqual(formatEta(840, opts), '~14m');
    assert.strictEqual(formatEta(5400, opts), '~1.5h');
  });
  it('says nothing beyond the horizon, where it is not yet news', () => {
    assert.strictEqual(formatEta(5 * 3600, opts), '');
  });
  it('says nothing for a non-estimate', () => {
    assert.strictEqual(formatEta(null, opts), '');
    assert.strictEqual(formatEta(0, opts), '');
    assert.strictEqual(formatEta(-100, opts), '');
  });
});

describe('history persistence', () => {
  it('round-trips a series', () => {
    h.writeHistory('sess-a', series(3, 1000, 100), { tmpDir });
    assert.strictEqual(h.readHistory('sess-a', { tmpDir }).length, 3);
  });
  it('returns an empty series for an unknown or corrupt file', () => {
    assert.deepStrictEqual(h.readHistory('sess-none', { tmpDir }), []);
    fs.writeFileSync(h.historyPath('sess-bad', tmpDir), '{ broken');
    assert.deepStrictEqual(h.readHistory('sess-bad', { tmpDir }), []);
  });
  it('discards malformed samples rather than propagating NaN into the rate', () => {
    fs.writeFileSync(h.historyPath('sess-junk', tmpDir),
      JSON.stringify({ samples: [[T, 1000], ['x', 'y'], [T + 90, null], [T + 180, 3000]] }));
    assert.deepStrictEqual(h.readHistory('sess-junk', { tmpDir }), [[T, 1000], [T + 180, 3000]]);
  });
  it('refuses an unsafe session id', () => {
    assert.strictEqual(h.writeHistory('../escape', [], { tmpDir }), false);
    assert.deepStrictEqual(h.readHistory('../escape', { tmpDir }), []);
  });
});

describe('window rescue', () => {
  const m = require('../lib/meter');
  const { resolveConfig } = require('../lib/config');
  const opts = resolveConfig({ file: {}, env: {} });

  it('corrects a 1M session the host reports as 200K', () => {
    // Left uncorrected this pegs every percentage at 100% within minutes.
    const misreported = {
      model: { id: 'claude-fable-5[1m]', display_name: 'Fable 5' },
      context_window: { context_window_size: 200000, total_input_tokens: 480000 },
    };
    assert.strictEqual(m.resolveWindow(misreported, opts), 1000000);
  });

  it('corrects from the token count alone, with no model hint', () => {
    // A count above the stated window proves the window wrong.
    const impossible = {
      model: { id: 'some-gateway-alias' },
      context_window: { context_window_size: 200000, total_input_tokens: 400000 },
    };
    assert.strictEqual(m.resolveWindow(impossible, opts), 1000000);
  });

  it('leaves a genuine 200K session alone', () => {
    const real = {
      model: { id: 'claude-opus-4-6', display_name: 'Opus 4.6' },
      context_window: { context_window_size: 200000, total_input_tokens: 90000 },
    };
    assert.strictEqual(m.resolveWindow(real, opts), 200000);
  });

  it('never corrects downward', () => {
    const big = {
      model: { display_name: 'Opus 5' },
      context_window: { context_window_size: 1000000, total_input_tokens: 10000 },
    };
    assert.strictEqual(m.resolveWindow(big, opts), 1000000);
  });

  it('can be switched off, or overridden outright', () => {
    const trusting = resolveConfig({ file: { bar: { trustReportedWindow: true } }, env: {} });
    const forced = resolveConfig({ file: { bar: { windowOverride: 500000 } }, env: {} });
    const misreported = {
      model: { id: 'claude-fable-5[1m]' },
      context_window: { context_window_size: 200000, total_input_tokens: 480000 },
    };
    assert.strictEqual(m.resolveWindow(misreported, trusting), 200000);
    assert.strictEqual(m.resolveWindow(misreported, forced), 500000);
  });

  it('recognises the extended-context marker in either field, in any casing', () => {
    assert.strictEqual(m.claimsExtendedContext({ model: { id: 'claude-opus-5[1M]' } }), true);
    assert.strictEqual(m.claimsExtendedContext({ model: { display_name: 'Opus 5 (1M context)' } }), true);
    assert.strictEqual(m.claimsExtendedContext({ model: { id: 'claude-opus-4-6' } }), false);
    assert.strictEqual(m.claimsExtendedContext({}), false);
  });
});
