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
  segments: Object.freeze(['model', 'dir', 'context', 'compactions']),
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

  // Token count at which auto-compaction fires, which is what the bar measures
  // against. null means "ask the host": Claude Code's documented default is to
  // compact as the conversation reaches the model's context limit, so the
  // window size stands in. Accepts the same forms the real setting does —
  // 200000, 500k, 1M, or a bare 100-1000 meaning thousands.
  autoCompactWindow: null,

  // Max output tokens the model may produce, which sets part of the reserve
  // Claude Code holds back before compacting. Only matters for models whose
  // limit is below 20,000.
  maxOutputTokens: null,

  // Take the host's reported window at face value, even when a model names
  // itself extended-context or the token count exceeds the window outright.
  trustReportedWindow: false,
  windowOverride: null,

  // Time until compaction, from the rate the window has been filling.
  showEta: true,
  etaHorizonSeconds: 4 * 3600,   // beyond this it is not yet news

  // Mark on the bar where compaction may arm early.
  showEarlyArm: true,
  earlyArmChar: '\u254E',   // ╎

  // Window size assumed when the host reports none. Extended-context models
  // are the case worth defaulting to; a host that knows better always says so.
  contextWindowFallback: 1000000,

  // Rate-limit colour bands. Separate from the context bar's: 80% of a weekly
  // allowance warrants more alarm than 80% of one conversation.
  limitThresholds: Object.freeze({ ok: 50, warn: 75, high: 90 }),

  usage: Object.freeze({
    showFiveHour: true,
    showSevenDay: true,
    // Knowing when the window comes back is useful before you are in trouble,
    // not only after — so this is on. 'auto' narrows it to the moments it is
    // actionable, false removes it.
    showReset: true,
    resetFormat: 'duration',   // or 'clock' for '3:45pm' 
    detail: 'compact',   // 'verbose' trades width for the projected figure
    showCost: true,
    showDuration: true,
    showLines: false,
  }),

  // Compaction count. Each summary loses detail, so the count — not the bar,
  // which is near-empty again after every compaction — is what says a
  // session has been running on summaries of summaries.
  compactions: Object.freeze({
    warnAt: 2,               // yellow from here
    highAt: 3,               // orange, and the new-session hint, from here
    showLast: false,         // append how long ago the last one was
    suggestNewSession: true, // say 'new session?' in the top band
    showZero: true,          // show '⟲ 0 compactions' rather than nothing
    label: 'long',           // 'long' spells out the word; 'short' is just ⟲N
  }),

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

/**
 * Number(null), Number('') and Number([]) are all 0 and all finite, so a naive
 * coercion turns an absent value into a real setting of zero — a monitor that
 * never warns, a debounce that warns constantly. An exported-but-empty env var
 * (`export CTXBAR_WIDTH=` in a shell rc) is the common way to hit this.
 */
function num(value, fallback) {
  if (value === null || value === undefined) return fallback;
  if (typeof value === 'string' && !value.trim()) return fallback;
  if (typeof value !== 'number' && typeof value !== 'string') return fallback;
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
  const cfg = (file && typeof file === 'object') ? file : readConfigFile(dir);

  // Both a nested {bar: {...}} and a flat {...} shape are accepted. Merging
  // them — rather than picking whichever exists — is what stops a config that
  // mixes the two from silently dropping half its keys, with the nested form
  // winning any collision because it is the more specific statement.
  const nested = (cfg && typeof cfg.bar === 'object' && cfg.bar) || {};
  const bar = Object.assign({}, cfg, nested);
  const th = (bar && typeof bar.thresholds === 'object' && bar.thresholds) || {};
  const mon = (cfg && typeof cfg.monitor === 'object' && cfg.monitor) || {};
  const use = (cfg && typeof cfg.usage === 'object' && cfg.usage) || {};
  const cmp = (cfg && typeof cfg.compactions === 'object' && cfg.compactions) || {};
  const envCompact = parseCountPair(env.CTXBAR_COMPACTIONS_THRESHOLDS);
  const lth = (cfg && typeof cfg.limitThresholds === 'object' && cfg.limitThresholds) || {};
  const envLimits = parseThresholdList(env.CTXBAR_LIMIT_THRESHOLDS);

  // NO_COLOR is the cross-tool convention; honour it above our own default.
  const colorDefault = env.NO_COLOR ? false : bool(bar.color, DEFAULTS.color);

  const width = Math.max(1, Math.min(80, Math.round(
    num(env.CTXBAR_WIDTH, num(bar.width, DEFAULTS.width))
  )));

  const envThresholds = parseThresholdList(env.CTXBAR_THRESHOLDS);

  const segments = parseSegmentList(env.CTXBAR_SEGMENTS) ||
    (Array.isArray(bar.segments) ? bar.segments.filter(s => typeof s === 'string') : null) ||
    DEFAULTS.segments;

  return Object.freeze({
    segments: Object.freeze(segments.length ? segments.slice() : DEFAULTS.segments.slice()),
    separator: typeof env.CTXBAR_SEPARATOR === 'string' ? env.CTXBAR_SEPARATOR
      : (typeof bar.separator === 'string' ? bar.separator : DEFAULTS.separator),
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
    autoCompactWindow: firstDefined(
      env.CTXBAR_COMPACT_WINDOW,
      bar.autoCompactWindow,
      readHostAutoCompactWindow(env),
      DEFAULTS.autoCompactWindow
    ),
    maxOutputTokens: firstDefined(env.CTXBAR_MAX_OUTPUT_TOKENS, bar.maxOutputTokens, DEFAULTS.maxOutputTokens),
    trustReportedWindow: bool(env.CTXBAR_TRUST_WINDOW, bool(bar.trustReportedWindow, DEFAULTS.trustReportedWindow)),
    windowOverride: firstDefined(env.CTXBAR_WINDOW_OVERRIDE, bar.windowOverride, DEFAULTS.windowOverride),
    showEta: bool(env.CTXBAR_SHOW_ETA, bool(bar.showEta, DEFAULTS.showEta)),
    etaHorizonSeconds: num(env.CTXBAR_ETA_HORIZON, num(bar.etaHorizonSeconds, DEFAULTS.etaHorizonSeconds)),
    showEarlyArm: bool(env.CTXBAR_EARLY_ARM, bool(bar.showEarlyArm, DEFAULTS.showEarlyArm)),
    earlyArmChar: oneChar(env.CTXBAR_EARLY_ARM_CHAR, oneChar(bar.earlyArmChar, DEFAULTS.earlyArmChar)),
    contextWindowFallback: num(
      env.CTXBAR_WINDOW_SIZE,
      num(bar.contextWindowFallback, DEFAULTS.contextWindowFallback)
    ),
    limitThresholds: Object.freeze({
      ok: envLimits ? envLimits[0] : num(lth.ok, DEFAULTS.limitThresholds.ok),
      warn: envLimits ? envLimits[1] : num(lth.warn, DEFAULTS.limitThresholds.warn),
      high: envLimits ? envLimits[2] : num(lth.high, DEFAULTS.limitThresholds.high),
    }),
    usage: Object.freeze({
      showFiveHour: bool(env.CTXBAR_SHOW_5H, bool(use.showFiveHour, DEFAULTS.usage.showFiveHour)),
      showSevenDay: bool(env.CTXBAR_SHOW_7D, bool(use.showSevenDay, DEFAULTS.usage.showSevenDay)),
      showReset: triState(env.CTXBAR_SHOW_RESET, triState(use.showReset, DEFAULTS.usage.showReset)),
      detail: (env.CTXBAR_USAGE_DETAIL || use.detail) === 'verbose' ? 'verbose' : DEFAULTS.usage.detail,
      resetFormat: (env.CTXBAR_RESET_FORMAT || use.resetFormat) === 'clock' ? 'clock' : DEFAULTS.usage.resetFormat,
      showCost: bool(env.CTXBAR_SHOW_COST, bool(use.showCost, DEFAULTS.usage.showCost)),
      showDuration: bool(env.CTXBAR_SHOW_DURATION, bool(use.showDuration, DEFAULTS.usage.showDuration)),
      showLines: bool(env.CTXBAR_SHOW_LINES, bool(use.showLines, DEFAULTS.usage.showLines)),
    }),
    compactions: Object.freeze(resolveCompactions(cmp, envCompact, env)),
    monitor: Object.freeze({
      enabled: bool(env.CTXBAR_MONITOR, bool(mon.enabled, DEFAULTS.monitor.enabled)),
      warnRemaining: num(env.CTXBAR_MONITOR_WARN, num(mon.warnRemaining, DEFAULTS.monitor.warnRemaining)),
      criticalRemaining: num(env.CTXBAR_MONITOR_CRITICAL, num(mon.criticalRemaining, DEFAULTS.monitor.criticalRemaining)),
      debounceCalls: Math.max(0, Math.round(num(env.CTXBAR_MONITOR_DEBOUNCE, num(mon.debounceCalls, DEFAULTS.monitor.debounceCalls)))),
      staleSeconds: Math.max(1, Math.round(num(mon.staleSeconds, DEFAULTS.monitor.staleSeconds))),
    }),
  });
}

/**
 * Both thresholds are counts of at least 1, and `highAt` is never below
 * `warnAt` — a config that inverts them would otherwise skip the yellow band
 * entirely, which reads as a bug rather than a choice.
 */
function resolveCompactions(cmp, envPair, env) {
  const d = DEFAULTS.compactions;
  const warnAt = Math.max(1, Math.round(envPair ? envPair[0] : num(cmp.warnAt, d.warnAt)));
  const highAt = Math.max(warnAt, Math.round(envPair ? envPair[1] : num(cmp.highAt, d.highAt)));
  return {
    warnAt,
    highAt,
    showLast: bool(env.CTXBAR_COMPACTIONS_SHOW_LAST, bool(cmp.showLast, d.showLast)),
    suggestNewSession: bool(env.CTXBAR_COMPACTIONS_SUGGEST, bool(cmp.suggestNewSession, d.suggestNewSession)),
    showZero: bool(env.CTXBAR_COMPACTIONS_SHOW_ZERO, bool(cmp.showZero, d.showZero)),
    label: (env.CTXBAR_COMPACTIONS_LABEL || cmp.label) === 'short' ? 'short' : d.label,
  };
}

/** Parse "2,3" into [2,3]; null if absent or malformed. */
function parseCountPair(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  const parts = raw.split(',').map(p => Number(p.trim()));
  if (parts.length !== 2 || parts.some(p => !Number.isFinite(p))) return null;
  return parts;
}

/** A forced true/false, or 'auto' to let the renderer decide. */
function triState(value, fallback) {
  if (value === true || value === false) return value;
  if (typeof value === 'string') {
    const v = value.trim().toLowerCase();
    if (v === 'auto') return 'auto';
    if (['1', 'true', 'yes', 'on'].includes(v)) return true;
    if (['0', 'false', 'no', 'off'].includes(v)) return false;
  }
  return fallback === undefined ? 'auto' : fallback;
}

/** First argument that is neither null nor undefined nor an empty string. */
function firstDefined() {
  for (let i = 0; i < arguments.length; i++) {
    const v = arguments[i];
    if (v === null || v === undefined) continue;
    if (typeof v === 'string' && !v.trim()) continue;
    return v;
  }
  return null;
}

/**
 * Read the user's own `autoCompactWindow` from Claude Code's settings.
 *
 * `/autocompact 500k` saves the value there, and a user who has moved their
 * compaction threshold means it for us too — reading it is the difference
 * between a bar that tracks their session and one that quietly measures
 * against a limit they changed. Best-effort and silent: this runs on every
 * repaint.
 */
function readHostAutoCompactWindow(env) {
  const e = env || process.env;
  const configDir = e.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(configDir, 'settings.json'), 'utf8'));
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed.autoCompactWindow != null ? parsed.autoCompactWindow : null;
    }
  } catch (e2) { /* absent, unreadable, or malformed — fall through */ }
  return null;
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

module.exports = { DEFAULTS, resolveConfig, parseCountPair, readConfigFile, readHostAutoCompactWindow, firstDefined, triState, parseThresholdList, parseSegmentList, oneChar, bool, num };
