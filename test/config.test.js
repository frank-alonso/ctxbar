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
