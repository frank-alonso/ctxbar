'use strict';
// Config resolution for ctxbar: file (walked up from cwd, then $HOME) with
// env-var overrides layered on top. Every reader is fail-soft — a malformed
// config must degrade to defaults, never throw into a hook that renders on
// every prompt.

const fs = require('fs');
const os = require('os');
const path = require('path');

const CONFIG_FILENAMES = ['.ctxbar.json', 'ctxbar.config.json'];
const MAX_WALK_DEPTH = 12;

const DEFAULTS = Object.freeze({
  // Line composition
  segments: Object.freeze(['model', 'dir', 'context']),
  separator: ' \u2502 ',

  // Rendering
  width: 10,
  filledChar: '█',        // full block
  emptyChar: '░',         // light shade
  showPercent: true,
  showTokens: false,
  criticalEmoji: '\u{1F480}',  // skull
  blinkCritical: true,
  color: true,

  // Percent thresholds (used context) at which the bar changes color.
  // Below `ok` -> green, below `warn` -> yellow, below `high` -> orange,
  // at/above `high` -> critical.
  thresholds: Object.freeze({ ok: 50, warn: 65, high: 80 }),

  // Claude Code reserves this share of the window for autocompact. The meter
  // renormalizes against it so 100% means "autocompact is firing now", not
  // "the raw window is full". Overridden dynamically when
  // CLAUDE_CODE_AUTO_COMPACT_WINDOW is set.
  autoCompactBufferPct: 16.5,

  // Window size assumed when the host reports none. Extended-context models
  // are the case worth defaulting to; a host that knows better always says so.
  contextWindowFallback: 1000000,

  // Agent-facing monitor hook
  monitor: Object.freeze({
    enabled: true,
    warnRemaining: 35,
    criticalRemaining: 25,
    debounceCalls: 5,
    staleSeconds: 60,
  }),
});

/** Read and parse the first config file found walking up from `dir`, then $HOME. */
function readConfigFile(dir) {
  const home = os.homedir();
  let current = dir;
  for (let i = 0; i < MAX_WALK_DEPTH; i++) {
    for (const name of CONFIG_FILENAMES) {
      try {
        const parsed = JSON.parse(fs.readFileSync(path.join(current, name), 'utf8'));
        if (parsed && typeof parsed === 'object') return parsed;
      } catch (e) { /* missing or unparseable -> keep walking */ }
    }
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  for (const name of CONFIG_FILENAMES) {
    try {
      const parsed = JSON.parse(fs.readFileSync(path.join(home, name), 'utf8'));
      if (parsed && typeof parsed === 'object') return parsed;
    } catch (e) { /* fall through to defaults */ }
  }
  return {};
}

function num(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function bool(value, fallback) {
  if (value === true || value === false) return value;
  if (typeof value === 'string') {
    const v = value.trim().toLowerCase();
    if (['1', 'true', 'yes', 'on'].includes(v)) return true;
    if (['0', 'false', 'no', 'off', ''].includes(v)) return false;
  }
  return fallback;
}

/** First non-empty grapheme-ish slice, so a stray multi-char value can't widen the bar. */
function oneChar(value, fallback) {
  if (typeof value !== 'string' || value.length === 0) return fallback;
  return Array.from(value)[0];
}

/**
 * Merge DEFAULTS <- config file <- env vars into a frozen, fully-populated
 * options object. `env` and `dir` are injectable for tests.
 */
function resolveConfig({ dir = process.cwd(), env = process.env, file = null } = {}) {
  const cfg = file || readConfigFile(dir);
  const bar = (cfg && typeof cfg.bar === 'object' && cfg.bar) || cfg || {};
  const th = (bar && typeof bar.thresholds === 'object' && bar.thresholds) || {};
  const mon = (cfg && typeof cfg.monitor === 'object' && cfg.monitor) || {};

  // NO_COLOR is the cross-tool convention; honour it above our own default.
  const colorDefault = env.NO_COLOR ? false : bool(bar.color, DEFAULTS.color);

  const width = Math.max(1, Math.min(80, Math.round(
    num(env.CTXBAR_WIDTH, num(bar.width, DEFAULTS.width))
  )));

  const envThresholds = parseThresholdList(env.CTXBAR_THRESHOLDS);

  const segments = parseSegmentList(env.CTXBAR_SEGMENTS) ||
    (Array.isArray(cfg.segments) ? cfg.segments.filter(s => typeof s === 'string') : null) ||
    DEFAULTS.segments;

  return Object.freeze({
    segments: Object.freeze(segments.length ? segments.slice() : DEFAULTS.segments.slice()),
    separator: typeof env.CTXBAR_SEPARATOR === 'string' ? env.CTXBAR_SEPARATOR
      : (typeof cfg.separator === 'string' ? cfg.separator : DEFAULTS.separator),
    width,
    filledChar: oneChar(env.CTXBAR_FILLED_CHAR, oneChar(bar.filledChar, DEFAULTS.filledChar)),
    emptyChar: oneChar(env.CTXBAR_EMPTY_CHAR, oneChar(bar.emptyChar, DEFAULTS.emptyChar)),
    showPercent: bool(env.CTXBAR_SHOW_PERCENT, bool(bar.showPercent, DEFAULTS.showPercent)),
    showTokens: bool(env.CTXBAR_SHOW_TOKENS, bool(bar.showTokens, DEFAULTS.showTokens)),
    criticalEmoji: typeof env.CTXBAR_EMOJI === 'string'
      ? env.CTXBAR_EMOJI
      : (typeof bar.criticalEmoji === 'string' ? bar.criticalEmoji : DEFAULTS.criticalEmoji),
    blinkCritical: bool(env.CTXBAR_BLINK, bool(bar.blinkCritical, DEFAULTS.blinkCritical)),
    color: bool(env.CTXBAR_COLOR, colorDefault),
    thresholds: Object.freeze({
      ok: envThresholds ? envThresholds[0] : num(th.ok, DEFAULTS.thresholds.ok),
      warn: envThresholds ? envThresholds[1] : num(th.warn, DEFAULTS.thresholds.warn),
      high: envThresholds ? envThresholds[2] : num(th.high, DEFAULTS.thresholds.high),
    }),
    autoCompactBufferPct: num(
      env.CTXBAR_BUFFER_PCT,
      num(bar.autoCompactBufferPct, DEFAULTS.autoCompactBufferPct)
    ),
    contextWindowFallback: num(
      env.CTXBAR_WINDOW_SIZE,
      num(bar.contextWindowFallback, DEFAULTS.contextWindowFallback)
    ),
    monitor: Object.freeze({
      enabled: bool(env.CTXBAR_MONITOR, bool(mon.enabled, DEFAULTS.monitor.enabled)),
      warnRemaining: num(env.CTXBAR_MONITOR_WARN, num(mon.warnRemaining, DEFAULTS.monitor.warnRemaining)),
      criticalRemaining: num(env.CTXBAR_MONITOR_CRITICAL, num(mon.criticalRemaining, DEFAULTS.monitor.criticalRemaining)),
      debounceCalls: Math.max(0, Math.round(num(env.CTXBAR_MONITOR_DEBOUNCE, num(mon.debounceCalls, DEFAULTS.monitor.debounceCalls)))),
      staleSeconds: Math.max(1, Math.round(num(mon.staleSeconds, DEFAULTS.monitor.staleSeconds))),
    }),
  });
}

/** Parse "model,dir,context" into an array; null if absent or empty. */
function parseSegmentList(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  const parts = raw.split(',').map(p => p.trim()).filter(Boolean);
  return parts.length ? parts : null;
}

/** Parse "50,65,80" into [50,65,80]; null if absent or malformed. */
function parseThresholdList(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  const parts = raw.split(',').map(p => Number(p.trim()));
  if (parts.length !== 3 || parts.some(p => !Number.isFinite(p))) return null;
  return parts;
}

module.exports = { DEFAULTS, resolveConfig, readConfigFile, parseThresholdList, parseSegmentList, oneChar, bool, num };
