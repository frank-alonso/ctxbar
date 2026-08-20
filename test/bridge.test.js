'use strict';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { describe, it } = require('./harness');
const b = require('../lib/bridge');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctxbar-bridge-'));

describe('isSafeSessionId', () => {
  it('accepts an ordinary session id', () => {
    assert.strictEqual(b.isSafeSessionId('941fc0d3-4ca9-43ca-92a2-04adc3d780e7'), true);
  });
  it('rejects anything that could escape the temp directory', () => {
    assert.strictEqual(b.isSafeSessionId('../../etc/passwd'), false);
    assert.strictEqual(b.isSafeSessionId('a/b'), false);
    assert.strictEqual(b.isSafeSessionId('a\\b'), false);
    assert.strictEqual(b.isSafeSessionId('a..b'), false);
  });
  it('rejects empty, absurdly long, and non-string ids', () => {
    assert.strictEqual(b.isSafeSessionId(''), false);
    assert.strictEqual(b.isSafeSessionId('x'.repeat(500)), false);
    assert.strictEqual(b.isSafeSessionId(null), false);
    assert.strictEqual(b.isSafeSessionId(42), false);
  });
  it('rejects a NUL byte', () => {
    assert.strictEqual(b.isSafeSessionId('abc\0def'), false);
  });
});

describe('writeBridge / readBridge', () => {
  it('round-trips metrics', () => {
    const id = 'session-roundtrip';
    assert.strictEqual(b.writeBridge(id, {
      remainingPct: 40, rawUsedPct: 60, normalizedUsedPct: 72, contextWindowSize: 1000000,
    }, { tmpDir, now: 1000 }), true);

    const read = b.readBridge(id, { tmpDir });
    assert.strictEqual(read.remaining_percentage, 40);
    assert.strictEqual(read.used_pct, 60);
    assert.strictEqual(read.normalized_used_pct, 72);
    assert.strictEqual(read.timestamp, 1000);
  });

  it('stores the raw percentage for the monitor, not the normalized one', () => {
    // The two must stay distinguishable: the bar reads one, the warning the other.
    const read = b.readBridge('session-roundtrip', { tmpDir });
    assert.notStrictEqual(read.used_pct, read.normalized_used_pct);
  });

  it('refuses to write for an unsafe session id', () => {
    assert.strictEqual(b.writeBridge('../escape', { remainingPct: 1 }, { tmpDir }), false);
    assert.strictEqual(b.readBridge('../escape', { tmpDir }), null);
  });

  it('returns null for a session that never wrote', () => {
    assert.strictEqual(b.readBridge('session-never-seen', { tmpDir }), null);
  });

  it('returns null rather than throwing on a corrupt bridge file', () => {
    fs.writeFileSync(b.bridgePath('session-corrupt', tmpDir), '{ truncated');
    assert.strictEqual(b.readBridge('session-corrupt', { tmpDir }), null);
  });
});

describe('isStale', () => {
  it('treats metrics older than the window as stale', () => {
    assert.strictEqual(b.isStale({ timestamp: 100 }, 60, 200), true);
    assert.strictEqual(b.isStale({ timestamp: 100 }, 60, 150), false);
  });
  it('treats a timestamp-less blob as fresh rather than discarding it', () => {
    assert.strictEqual(b.isStale({}, 60, 999999), false);
  });
});

describe('sentinel', () => {
  it('round-trips the debounce state', () => {
    b.writeSentinel('session-sentinel', { callsSinceWarn: 3, lastLevel: 'warning' }, { tmpDir });
    const s = b.readSentinel('session-sentinel', { tmpDir });
    assert.strictEqual(s.callsSinceWarn, 3);
    assert.strictEqual(s.lastLevel, 'warning');
  });
  it('returns null when absent', () => {
    assert.strictEqual(b.readSentinel('session-no-sentinel', { tmpDir }), null);
  });
});

describe('atomic writes', () => {
  it('leaves no temp file behind', () => {
    b.writeBridge('session-atomic', { remainingPct: 50, rawUsedPct: 50 }, { tmpDir });
    const leftovers = fs.readdirSync(tmpDir).filter(f => f.indexOf('.tmp') !== -1);
    assert.deepStrictEqual(leftovers, []);
  });
  it('reports failure rather than throwing when the path is unwritable', () => {
    assert.strictEqual(b.writeJsonAtomic(path.join(tmpDir, 'no', 'such', 'dir', 'x.json'), { a: 1 }), false);
  });
});

describe('clearSentinel', () => {
  it('removes the debounce state', () => {
    b.writeSentinel('session-clear', { callsSinceWarn: 3 }, { tmpDir });
    assert.strictEqual(b.clearSentinel('session-clear', { tmpDir }), true);
    assert.strictEqual(b.readSentinel('session-clear', { tmpDir }), null);
  });
  it('treats an already-absent sentinel as success', () => {
    assert.strictEqual(b.clearSentinel('session-never', { tmpDir }), true);
  });
  it('refuses an unsafe session id', () => {
    assert.strictEqual(b.clearSentinel('../escape', { tmpDir }), false);
  });
});
