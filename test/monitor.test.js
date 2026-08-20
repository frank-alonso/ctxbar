'use strict';
const assert = require('assert');
const { describe, it } = require('./harness');
const { decide, supportsInjection, buildMessage } = require('../lib/monitor');
const { resolveConfig } = require('../lib/config');

const mon = resolveConfig({ file: {}, env: {} }).monitor;

describe('supportsInjection', () => {
  it('allows only the context-injection events', () => {
    assert.strictEqual(supportsInjection('PostToolUse'), true);
    assert.strictEqual(supportsInjection('AfterTool'), true);
  });
  it('stays silent on every other event, including a missing name', () => {
    assert.strictEqual(supportsInjection('Stop'), false);
    assert.strictEqual(supportsInjection('PreCompact'), false);
    assert.strictEqual(supportsInjection(''), false);
    assert.strictEqual(supportsInjection(undefined), false);
  });
});

describe('decide', () => {
  const metrics = remaining => ({ remaining_percentage: remaining, used_pct: 100 - remaining });

  it('says nothing while context is plentiful', () => {
    assert.strictEqual(decide(metrics(80), null, mon).emit, false);
    assert.strictEqual(decide(metrics(36), null, mon).emit, false);
  });

  it('warns on the first crossing, without waiting out a debounce', () => {
    const r = decide(metrics(35), null, mon);
    assert.strictEqual(r.emit, true);
    assert.strictEqual(r.level, 'warning');
  });

  it('escalates to critical at the lower threshold', () => {
    assert.strictEqual(decide(metrics(25), null, mon).level, 'critical');
    assert.strictEqual(decide(metrics(5), null, mon).level, 'critical');
  });

  it('stays quiet during the debounce window but keeps counting', () => {
    const r = decide(metrics(30), { callsSinceWarn: 1, lastLevel: 'warning' }, mon);
    assert.strictEqual(r.emit, false);
    assert.strictEqual(r.sentinel.callsSinceWarn, 2);
  });

  it('speaks again once the debounce window elapses', () => {
    const r = decide(metrics(30), { callsSinceWarn: 4, lastLevel: 'warning' }, mon);
    assert.strictEqual(r.emit, true);
    assert.strictEqual(r.sentinel.callsSinceWarn, 0);
  });

  it('breaks the debounce when severity climbs', () => {
    const r = decide(metrics(20), { callsSinceWarn: 1, lastLevel: 'warning' }, mon);
    assert.strictEqual(r.emit, true);
    assert.strictEqual(r.level, 'critical');
  });

  it('does not re-break the debounce once already critical', () => {
    const r = decide(metrics(20), { callsSinceWarn: 1, lastLevel: 'critical' }, mon);
    assert.strictEqual(r.emit, false);
  });

  it('honours the disabled switch', () => {
    const off = Object.assign({}, mon, { enabled: false });
    assert.strictEqual(decide(metrics(5), null, off).emit, false);
  });

  it('says nothing without metrics', () => {
    assert.strictEqual(decide(null, null, mon).emit, false);
  });

  it('ignores a malformed percentage rather than warning on NaN', () => {
    assert.strictEqual(decide({ remaining_percentage: 'low' }, null, mon).emit, false);
  });

  it('derives used_pct when the bridge omits it', () => {
    const r = decide({ remaining_percentage: 30 }, null, mon);
    assert.ok(r.message.indexOf('70%') !== -1);
  });
});

describe('buildMessage', () => {
  it('quotes both figures', () => {
    const msg = buildMessage('warning', 70, 30);
    assert.ok(msg.indexOf('70%') !== -1 && msg.indexOf('30%') !== -1);
  });
  it('stays advisory — it defers to the user rather than commanding the model', () => {
    const msg = buildMessage('critical', 90, 10);
    assert.ok(/tell the user/i.test(msg));
    assert.ok(/do not autonomously/i.test(msg));
  });
});

describe('decide — event suppression', () => {
  const metrics = remaining => ({ remaining_percentage: remaining, used_pct: 100 - remaining });

  it('does not spend the warning on an event that cannot deliver it', () => {
    // A Stop or PreCompact event used to consume the emission and reset the
    // debounce to zero, so the model never heard about it.
    const r = decide(metrics(30), null, mon, false);
    assert.strictEqual(r.emit, false);
    assert.notStrictEqual(r.sentinel.callsSinceWarn, 0);
  });

  it('still delivers on the next event that can inject', () => {
    const suppressed = decide(metrics(30), null, mon, false);
    const delivered = decide(metrics(30), suppressed.sentinel, mon, true);
    assert.strictEqual(delivered.emit, true);
  });

  it('treats an omitted flag as deliverable, for callers that do not pass one', () => {
    assert.strictEqual(decide(metrics(30), null, mon).emit, true);
  });
});

describe('decide — recovery after compaction', () => {
  const metrics = remaining => ({ remaining_percentage: remaining, used_pct: 100 - remaining });

  it('asks for the debounce state to be cleared once context recovers', () => {
    const r = decide(metrics(90), { callsSinceWarn: 2, lastLevel: 'warning' }, mon, true);
    assert.strictEqual(r.emit, false);
    assert.strictEqual(r.clearSentinel, true);
  });

  it('does not ask for a clear when there was no state to begin with', () => {
    assert.strictEqual(decide(metrics(90), null, mon, true).clearSentinel, false);
  });

  it('warns immediately on the next crossing after a recovery', () => {
    // Without the clear, the stale counter swallowed the first warning of the
    // new cycle — the one most worth hearing.
    const recovered = decide(metrics(90), { callsSinceWarn: 2, lastLevel: 'warning' }, mon, true);
    assert.strictEqual(recovered.clearSentinel, true);
    const afterClear = decide(metrics(35), null, mon, true);
    assert.strictEqual(afterClear.emit, true);
  });
});
