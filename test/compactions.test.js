'use strict';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { describe, it } = require('./harness');
const k = require('../lib/compactions');
const { resolveConfig } = require('../lib/config');
const { renderStatusline } = require('../lib/statusline');

const opts = resolveConfig({ file: { bar: { color: false } }, env: {} });
const colorOpts = resolveConfig({ file: {}, env: {} });
const NOW = 1738400000;
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctxbar-cmp-'));
let n = 0;
const fresh = () => {
  n += 1;
  return { sid: `sess-${n}`, file: path.join(tmpDir, `t-${n}.jsonl`) };
};

/** A transcript line as Claude Code writes it. */
const boundary = (trigger, iso, preTokens) => JSON.stringify({
  type: 'system', subtype: 'compact_boundary', content: 'Conversation compacted',
  timestamp: iso || '2026-11-27T23:06:24.878Z',
  compactMetadata: { trigger, preTokens: preTokens || 500000 },
});
const chatter = (text) => JSON.stringify({ type: 'user', message: { content: text || 'hello' } });

describe('parseBoundary', () => {
  it('reads an automatic compaction', () => {
    const b = k.parseBoundary(boundary('auto', '2026-11-27T23:06:24.878Z', 526635));
    assert.strictEqual(b.trigger, 'auto');
    assert.strictEqual(b.preTokens, 526635);
    assert.strictEqual(b.at, Math.floor(Date.parse('2026-11-27T23:06:24.878Z') / 1000));
  });
  it('reads a manual one', () => {
    assert.strictEqual(k.parseBoundary(boundary('manual')).trigger, 'manual');
  });
  it('treats an unrecognised trigger as automatic', () => {
    assert.strictEqual(k.parseBoundary(boundary('something-new')).trigger, 'auto');
  });
  it('ignores a message that merely mentions the marker', () => {
    // A user pasting a transcript line, or this very test file being read in.
    assert.strictEqual(k.parseBoundary(chatter('"subtype":"compact_boundary"')), null);
  });
  it('ignores malformed lines', () => {
    assert.strictEqual(k.parseBoundary('{"compact_boundary": '), null);
    assert.strictEqual(k.parseBoundary(''), null);
    assert.strictEqual(k.parseBoundary(null), null);
  });
});

describe('tallyText', () => {
  it('counts auto and manual separately and keeps the latest', () => {
    const text = [
      chatter(), boundary('auto', '2026-11-27T10:00:00Z', 400000),
      chatter(), boundary('manual', '2026-11-27T12:00:00Z', 300000),
      chatter(), boundary('auto', '2026-11-27T11:00:00Z', 450000),
    ].join('\n');
    const t = k.tallyText(text, k.emptyTally());
    assert.strictEqual(t.auto, 2);
    assert.strictEqual(t.manual, 1);
    assert.strictEqual(t.lastAt, Date.parse('2026-11-27T12:00:00Z') / 1000);
    assert.strictEqual(t.lastPreTokens, 300000);
  });
  it('adds to an existing tally without mutating it', () => {
    const before = { auto: 2, manual: 0, lastAt: null, lastPreTokens: null };
    const after = k.tallyText(boundary('auto'), before);
    assert.strictEqual(after.auto, 3);
    assert.strictEqual(before.auto, 2);
  });
});

describe('scanTranscript', () => {
  it('counts what is in the file', () => {
    const { sid, file } = fresh();
    fs.writeFileSync(file, [chatter(), boundary('auto'), chatter(), boundary('auto'), ''].join('\n'));
    const t = k.scanTranscript(file, sid, { tmpDir });
    assert.strictEqual(t.auto, 2);
    assert.strictEqual(t.manual, 0);
  });

  it('reads only what was appended, without double counting', () => {
    const { sid, file } = fresh();
    fs.writeFileSync(file, boundary('auto') + '\n');
    assert.strictEqual(k.scanTranscript(file, sid, { tmpDir }).auto, 1);
    assert.strictEqual(k.scanTranscript(file, sid, { tmpDir }).auto, 1);
    fs.appendFileSync(file, chatter() + '\n' + boundary('manual') + '\n');
    const t = k.scanTranscript(file, sid, { tmpDir });
    assert.strictEqual(t.auto, 1);
    assert.strictEqual(t.manual, 1);
    const cache = JSON.parse(fs.readFileSync(k.cachePath(sid, tmpDir), 'utf8'));
    assert.strictEqual(cache.offset, fs.statSync(file).size);
  });

  it('leaves a half-written last line for the next render', () => {
    // The host may be mid-write; counting a fragment would either miss it or,
    // once completed, count it twice.
    const { sid, file } = fresh();
    const line = boundary('auto');
    fs.writeFileSync(file, chatter() + '\n' + line.slice(0, 40));
    assert.strictEqual(k.scanTranscript(file, sid, { tmpDir }).auto, 0);
    fs.appendFileSync(file, line.slice(40) + '\n');
    assert.strictEqual(k.scanTranscript(file, sid, { tmpDir }).auto, 1);
  });

  it('starts over when the file shrinks', () => {
    const { sid, file } = fresh();
    fs.writeFileSync(file, [boundary('auto'), boundary('auto'), boundary('auto'), ''].join('\n'));
    assert.strictEqual(k.scanTranscript(file, sid, { tmpDir }).auto, 3);
    fs.writeFileSync(file, boundary('auto') + '\n');
    assert.strictEqual(k.scanTranscript(file, sid, { tmpDir }).auto, 1);
  });

  it('starts over when the session points at a different transcript', () => {
    const a = fresh();
    const other = path.join(tmpDir, 'other.jsonl');
    fs.writeFileSync(a.file, [boundary('auto'), boundary('auto'), ''].join('\n'));
    fs.writeFileSync(other, chatter() + '\n');
    assert.strictEqual(k.scanTranscript(a.file, a.sid, { tmpDir }).auto, 2);
    assert.strictEqual(k.scanTranscript(other, a.sid, { tmpDir }).auto, 0);
  });

  it('finishes a large transcript over several renders', () => {
    const { sid, file } = fresh();
    const lines = [];
    for (let i = 0; i < 40; i++) lines.push(chatter('x'.repeat(200)), boundary('auto'));
    fs.writeFileSync(file, lines.join('\n') + '\n');
    const size = fs.statSync(file).size;
    let t;
    let renders = 0;
    do {
      t = k.scanTranscript(file, sid, { tmpDir, maxBytes: 4096 });
      renders += 1;
    } while (JSON.parse(fs.readFileSync(k.cachePath(sid, tmpDir), 'utf8')).offset < size && renders < 100);
    assert.ok(renders > 1);
    assert.strictEqual(t.auto, 40);
  });

  it('steps over a line longer than the whole read window', () => {
    const { sid, file } = fresh();
    fs.writeFileSync(file, [chatter('z'.repeat(10000)), boundary('auto'), ''].join('\n'));
    let t;
    for (let i = 0; i < 10; i++) t = k.scanTranscript(file, sid, { tmpDir, maxBytes: 4096 });
    assert.strictEqual(t.auto, 1);
  });

  it('handles lines that span read chunks', () => {
    // Over 1MB of chatter puts a boundary line across a chunk edge.
    const { sid, file } = fresh();
    const big = chatter('y'.repeat(1024 * 1024 - 30));
    fs.writeFileSync(file, [big, boundary('auto'), big, boundary('manual'), ''].join('\n'));
    const t = k.scanTranscript(file, sid, { tmpDir });
    assert.strictEqual(t.auto, 1);
    assert.strictEqual(t.manual, 1);
  });

  it('reads a transcript not yet written as zero, not unknown', () => {
    // The host names the file before its first line lands.
    assert.deepStrictEqual(k.scanTranscript(path.join(tmpDir, 'missing.jsonl'), 'sess-x', { tmpDir }), k.emptyTally());
  });

  it('returns null rather than throwing when it cannot know', () => {
    assert.strictEqual(k.scanTranscript(undefined, 'sess-x', { tmpDir }), null);
    assert.strictEqual(k.scanTranscript(tmpDir, 'sess-dir', { tmpDir }), null);
    const { file } = fresh();
    fs.writeFileSync(file, boundary('auto') + '\n');
    assert.strictEqual(k.scanTranscript(file, '../escape', { tmpDir }), null);
  });

  it('recovers from a corrupt cache', () => {
    const { sid, file } = fresh();
    fs.writeFileSync(file, boundary('auto') + '\n');
    fs.writeFileSync(k.cachePath(sid, tmpDir), '{not json');
    assert.strictEqual(k.scanTranscript(file, sid, { tmpDir }).auto, 1);
  });
});

describe('renderCompactions', () => {
  const tally = (auto, manual, lastAt) => ({ auto, manual: manual || 0, lastAt: lastAt || null, lastPreTokens: null });
  const short = resolveConfig({ file: { bar: { color: false }, compactions: { label: 'short' } }, env: {} });

  it('says zero out loud, so a clean session cannot look uninstalled', () => {
    assert.strictEqual(k.renderCompactions(tally(0), opts, NOW), '⟲ 0 compactions');
  });
  it('can stay silent at zero instead', () => {
    const o = resolveConfig({ file: { bar: { color: false }, compactions: { showZero: false } }, env: {} });
    assert.strictEqual(k.renderCompactions(tally(0), o, NOW), '');
  });
  it('renders nothing when the count is unknown, rather than a false zero', () => {
    assert.strictEqual(k.renderCompactions(null, opts, NOW), '');
  });
  it('spells out the count', () => {
    assert.strictEqual(k.renderCompactions(tally(1), opts, NOW), '⟲ 1 compaction');
    assert.strictEqual(k.renderCompactions(tally(2), opts, NOW), '⟲ 2 compactions');
  });
  it('suggests a new session in the top band', () => {
    assert.strictEqual(k.renderCompactions(tally(3), opts, NOW), '⟲ 3 compactions · new session?');
    const quiet = resolveConfig({ file: { bar: { color: false }, compactions: { suggestNewSession: false } }, env: {} });
    assert.strictEqual(k.renderCompactions(tally(3), quiet, NOW), '⟲ 3 compactions');
  });
  it('counts manual compactions toward the total but names them', () => {
    assert.strictEqual(k.renderCompactions(tally(1, 1), opts, NOW), '⟲ 2 compactions (1 manual)');
  });
  it('shows how long ago when asked, and never for zero', () => {
    const o = resolveConfig({ file: { bar: { color: false }, compactions: { showLast: true } }, env: {} });
    assert.strictEqual(k.renderCompactions(tally(1, 0, NOW - 720), o, NOW), '⟲ 1 compaction · last 12m ago');
    assert.strictEqual(k.renderCompactions(tally(0, 0, NOW - 720), o, NOW), '⟲ 0 compactions');
  });
  it('has a short form', () => {
    assert.strictEqual(k.renderCompactions(tally(0), short, NOW), '⟲0');
    assert.strictEqual(k.renderCompactions(tally(3), short, NOW), '⟲3 new session?');
    const env = resolveConfig({ file: { bar: { color: false } }, env: { CTXBAR_COMPACTIONS_LABEL: 'short' } });
    assert.strictEqual(k.renderCompactions(tally(2), env, NOW), '⟲2');
  });
  it('escalates colour with the count', () => {
    assert.ok(k.renderCompactions(tally(0), colorOpts, NOW).startsWith('\x1b[2m'));
    assert.ok(k.renderCompactions(tally(1), colorOpts, NOW).startsWith('\x1b[2m'));
    assert.ok(k.renderCompactions(tally(2), colorOpts, NOW).startsWith('\x1b[33m'));
    assert.ok(k.renderCompactions(tally(3), colorOpts, NOW).startsWith('\x1b[38;5;208m'));
  });
});

describe('compactions config', () => {
  it('defaults to 2 and 3', () => {
    assert.strictEqual(opts.compactions.warnAt, 2);
    assert.strictEqual(opts.compactions.highAt, 3);
  });
  it('takes thresholds from the environment', () => {
    const o = resolveConfig({ file: {}, env: { CTXBAR_COMPACTIONS_THRESHOLDS: '1,2' } });
    assert.strictEqual(o.compactions.warnAt, 1);
    assert.strictEqual(o.compactions.highAt, 2);
  });
  it('never lets highAt fall below warnAt, or either below 1', () => {
    const o = resolveConfig({ file: { compactions: { warnAt: 0, highAt: -4 } }, env: {} });
    assert.strictEqual(o.compactions.warnAt, 1);
    assert.strictEqual(o.compactions.highAt, 1);
  });
  it('is on by default', () => {
    assert.ok(opts.segments.includes('compactions'));
  });
});

describe('compactions segment in the line', () => {
  it('renders from the context the hook hands it', () => {
    const o = resolveConfig({ file: { bar: { color: false }, segments: ['dir', 'compactions'] }, env: {} });
    const line = renderStatusline({ workspace: { current_dir: '/x/proj' } }, o,
      { now: NOW, compactions: { auto: 2, manual: 0, lastAt: null, lastPreTokens: null } });
    assert.strictEqual(line, 'proj │ ⟲ 2 compactions');
  });
  it('drops out of the line, separator and all, when the count is unknown', () => {
    const o = resolveConfig({ file: { bar: { color: false }, segments: ['dir', 'compactions'] }, env: {} });
    assert.strictEqual(renderStatusline({ workspace: { current_dir: '/x/proj' } }, o, { now: NOW }), 'proj');
  });
});
