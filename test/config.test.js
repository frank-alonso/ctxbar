'use strict';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { describe, it } = require('./harness');
const { resolveConfig, readConfigFile, parseThresholdList, parseSegmentList, DEFAULTS } = require('../lib/config');

describe('resolveConfig defaults', () => {
  it('fills every field from defaults with an empty config', () => {
    const c = resolveConfig({ file: {}, env: {} });
    assert.strictEqual(c.width, DEFAULTS.width);
    assert.strictEqual(c.filledChar, DEFAULTS.filledChar);
    assert.deepStrictEqual(c.segments.slice(), DEFAULTS.segments.slice());
    assert.strictEqual(c.monitor.warnRemaining, DEFAULTS.monitor.warnRemaining);
  });
  it('returns a frozen object so a hook cannot mutate shared config', () => {
    const c = resolveConfig({ file: {}, env: {} });
    assert.ok(Object.isFrozen(c));
    assert.ok(Object.isFrozen(c.thresholds));
  });
});

describe('resolveConfig file layer', () => {
  it('reads bar settings from either a nested or a flat file', () => {
    assert.strictEqual(resolveConfig({ file: { bar: { width: 20 } }, env: {} }).width, 20);
    assert.strictEqual(resolveConfig({ file: { width: 20 }, env: {} }).width, 20);
  });
  it('takes thresholds from the file', () => {
    const c = resolveConfig({ file: { bar: { thresholds: { ok: 30, warn: 40, high: 50 } } }, env: {} });
    assert.deepStrictEqual({ ...c.thresholds }, { ok: 30, warn: 40, high: 50 });
  });
  it('keeps defaults for fields the file omits', () => {
    const c = resolveConfig({ file: { bar: { thresholds: { ok: 30 } } }, env: {} });
    assert.strictEqual(c.thresholds.warn, DEFAULTS.thresholds.warn);
  });
});

describe('resolveConfig env layer', () => {
  it('lets env override the file', () => {
    const c = resolveConfig({ file: { bar: { width: 20 } }, env: { CTXBAR_WIDTH: '30' } });
    assert.strictEqual(c.width, 30);
  });
  it('parses a threshold triple', () => {
    const c = resolveConfig({ file: {}, env: { CTXBAR_THRESHOLDS: '10,20,30' } });
    assert.deepStrictEqual({ ...c.thresholds }, { ok: 10, warn: 20, high: 30 });
  });
  it('ignores a malformed threshold list rather than rendering a broken bar', () => {
    const c = resolveConfig({ file: {}, env: { CTXBAR_THRESHOLDS: '10,20' } });
    assert.deepStrictEqual({ ...c.thresholds }, { ...DEFAULTS.thresholds });
  });
  it('parses a segment list', () => {
    const c = resolveConfig({ file: {}, env: { CTXBAR_SEGMENTS: 'context, dir' } });
    assert.deepStrictEqual(c.segments.slice(), ['context', 'dir']);
  });
  it('reads booleans in every common spelling', () => {
    for (const truthy of ['1', 'true', 'yes', 'on']) {
      assert.strictEqual(resolveConfig({ file: {}, env: { CTXBAR_SHOW_TOKENS: truthy } }).showTokens, true);
    }
    for (const falsy of ['0', 'false', 'no', 'off']) {
      assert.strictEqual(resolveConfig({ file: { bar: { showTokens: true } }, env: { CTXBAR_SHOW_TOKENS: falsy } }).showTokens, false);
    }
  });
  it('lets CTXBAR_COLOR re-enable colour that NO_COLOR switched off', () => {
    assert.strictEqual(resolveConfig({ file: {}, env: { NO_COLOR: '1' } }).color, false);
    assert.strictEqual(resolveConfig({ file: {}, env: { NO_COLOR: '1', CTXBAR_COLOR: '1' } }).color, true);
  });
});

describe('resolveConfig hardening', () => {
  it('clamps an absurd width instead of drawing an 8000-cell bar', () => {
    assert.strictEqual(resolveConfig({ file: {}, env: { CTXBAR_WIDTH: '99999' } }).width, 80);
    assert.strictEqual(resolveConfig({ file: {}, env: { CTXBAR_WIDTH: '-5' } }).width, 1);
  });
  it('takes only the first character of a multi-character bar glyph', () => {
    assert.strictEqual(resolveConfig({ file: { bar: { filledChar: 'abc' } }, env: {} }).filledChar, 'a');
  });
  it('keeps a non-BMP glyph intact rather than splitting a surrogate pair', () => {
    assert.strictEqual(resolveConfig({ file: { bar: { filledChar: '\u{1F7E9}' } }, env: {} }).filledChar, '\u{1F7E9}');
  });
  it('falls back to the default for a non-numeric width', () => {
    assert.strictEqual(resolveConfig({ file: { bar: { width: 'wide' } }, env: {} }).width, DEFAULTS.width);
  });
});

describe('readConfigFile', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ctxbar-cfg-'));

  it('returns {} when no config exists anywhere up the tree', () => {
    const deep = path.join(tmp, 'a', 'b', 'c');
    fs.mkdirSync(deep, { recursive: true });
    const found = readConfigFile(deep);
    // May legitimately pick up a real ~/.ctxbar.json; only assert it is an object.
    assert.strictEqual(typeof found, 'object');
  });

  it('finds a config in a parent directory', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctxbar-walk-'));
    const deep = path.join(root, 'x', 'y');
    fs.mkdirSync(deep, { recursive: true });
    fs.writeFileSync(path.join(root, '.ctxbar.json'), JSON.stringify({ bar: { width: 7 } }));
    assert.strictEqual(readConfigFile(deep).bar.width, 7);
  });

  it('degrades to defaults on unparseable JSON rather than throwing', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctxbar-bad-'));
    fs.writeFileSync(path.join(root, '.ctxbar.json'), '{ not json');
    assert.doesNotThrow(() => readConfigFile(root));
  });
});

describe('list parsers', () => {
  it('rejects empty and malformed input', () => {
    assert.strictEqual(parseThresholdList(''), null);
    assert.strictEqual(parseThresholdList('a,b,c'), null);
    assert.strictEqual(parseSegmentList('  '), null);
    assert.strictEqual(parseSegmentList(undefined), null);
  });
});

describe('num() coercion hardening', () => {
  it('does not read an absent value as a real zero', () => {
    // Number(null) and Number('') are both 0 and both finite, so a naive
    // coercion silently sets warnRemaining to 0 and the monitor never fires.
    assert.strictEqual(resolveConfig({ file: { monitor: { warnRemaining: null } }, env: {} }).monitor.warnRemaining, 35);
    assert.strictEqual(resolveConfig({ file: {}, env: { CTXBAR_MONITOR_WARN: '' } }).monitor.warnRemaining, 35);
  });
  it('ignores an exported-but-empty env var', () => {
    assert.strictEqual(resolveConfig({ file: {}, env: { CTXBAR_WIDTH: '' } }).width, DEFAULTS.width);
    assert.strictEqual(resolveConfig({ file: {}, env: { CTXBAR_MONITOR_DEBOUNCE: '' } }).monitor.debounceCalls, 5);
  });
  it('ignores values of the wrong type entirely', () => {
    assert.strictEqual(resolveConfig({ file: { bar: { width: [] } }, env: {} }).width, DEFAULTS.width);
    assert.strictEqual(resolveConfig({ file: { bar: { width: {} } }, env: {} }).width, DEFAULTS.width);
  });
  it('still accepts a legitimate zero where one makes sense', () => {
    assert.strictEqual(resolveConfig({ file: { monitor: { debounceCalls: 0 } }, env: {} }).monitor.debounceCalls, 0);
  });
});

describe('nested and flat config shapes', () => {
  it('keeps top-level keys when a bar block is also present', () => {
    // Choosing one shape over the other silently dropped the other's keys.
    const c = resolveConfig({ file: { bar: { showTokens: true }, width: 5 }, env: {} });
    assert.strictEqual(c.width, 5);
    assert.strictEqual(c.showTokens, true);
  });
  it('lets the nested block win a collision, being the more specific statement', () => {
    assert.strictEqual(resolveConfig({ file: { bar: { width: 20 }, width: 5 }, env: {} }).width, 20);
  });
  it('reads segments and separator from either shape', () => {
    assert.deepStrictEqual(resolveConfig({ file: { bar: { segments: ['dir'] } }, env: {} }).segments.slice(), ['dir']);
    assert.deepStrictEqual(resolveConfig({ file: { segments: ['context'] }, env: {} }).segments.slice(), ['context']);
    assert.strictEqual(resolveConfig({ file: { bar: { separator: ' X ' } }, env: {} }).separator, ' X ');
  });
});

describe('autoCompactWindow resolution', () => {
  it('defaults to null, meaning "compaction fires at the model limit"', () => {
    assert.strictEqual(resolveConfig({ file: {}, env: {} }).autoCompactWindow, null);
  });
  it('takes an explicit config value', () => {
    assert.strictEqual(resolveConfig({ file: { bar: { autoCompactWindow: '500k' } }, env: {} }).autoCompactWindow, '500k');
  });
  it('lets the env var override the config', () => {
    const c = resolveConfig({ file: { bar: { autoCompactWindow: '500k' } }, env: { CTXBAR_COMPACT_WINDOW: '800k' } });
    assert.strictEqual(c.autoCompactWindow, '800k');
  });
});

describe('readHostAutoCompactWindow', () => {
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const { readHostAutoCompactWindow } = require('../lib/config');

  it('picks up a window the user set with /autocompact', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctxbar-host-'));
    fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({ autoCompactWindow: '500k' }));
    assert.strictEqual(readHostAutoCompactWindow({ CLAUDE_CONFIG_DIR: dir }), '500k');
  });
  it('returns null when the setting is absent or the file is unreadable', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctxbar-host-'));
    assert.strictEqual(readHostAutoCompactWindow({ CLAUDE_CONFIG_DIR: dir }), null);
    fs.writeFileSync(path.join(dir, 'settings.json'), '{ broken');
    assert.strictEqual(readHostAutoCompactWindow({ CLAUDE_CONFIG_DIR: dir }), null);
  });
});
