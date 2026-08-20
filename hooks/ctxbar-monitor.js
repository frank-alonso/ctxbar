#!/usr/bin/env node
'use strict';
// ctxbar monitor hook (PostToolUse).
//
// The status line tells *you* how much context is left. This tells the model.
// It runs after each tool call, reads the metrics the status line left behind,
// and injects a short advisory into the conversation when context runs low.
//
// It never blocks or fails a tool call: every error path exits 0 silently.

const { resolveConfig } = require('../lib/config');
const { readBridge, isStale, readSentinel, writeSentinel, clearSentinel } = require('../lib/bridge');
const { decide, supportsInjection } = require('../lib/monitor');

const STDIN_TIMEOUT_MS = 10000;

function main(raw) {
  let data;
  try {
    data = JSON.parse(raw);
  } catch (e) {
    return '';
  }
  // JSON.parse('null') succeeds and yields null, and 'true' yields a boolean.
  if (!data || typeof data !== 'object') return '';

  const sessionId = data.session_id;
  if (!sessionId) return '';

  const cwd = data.cwd || process.cwd();
  const opts = resolveConfig({ dir: cwd });
  if (!opts.monitor.enabled) return '';

  const metrics = readBridge(sessionId);
  // No bridge file means the status line hasn't run for this session — a
  // subagent, or a fresh session. Nothing to report yet.
  if (!metrics) return '';
  if (isStale(metrics, opts.monitor.staleSeconds)) return '';

  // Whether this event can carry a message is an input to the decision, not a
  // filter on its output: deciding first and discarding after would let a
  // Stop or PreCompact event consume the warning and reset the debounce, and
  // the model would never hear it.
  const eventName = (data.hook_event_name || '').trim();
  const canInject = supportsInjection(eventName);

  const result = decide(metrics, readSentinel(sessionId), opts.monitor, canInject);

  if (result.clearSentinel) {
    clearSentinel(sessionId);
    return '';
  }

  // Persist before speaking, and stay silent if the write failed. The absence
  // of a sentinel reads as "never warned", so warning anyway on an unwritable
  // temp directory would re-warn on every single tool call, forever — the
  // exact thing the debounce exists to prevent.
  if (result.sentinel && !writeSentinel(sessionId, result.sentinel)) return '';
  if (!result.emit || !canInject) return '';

  return JSON.stringify({
    hookSpecificOutput: {
      hookEventName: eventName,
      additionalContext: result.message,
    },
  });
}

if (require.main === module) {
  let input = '';
  const timer = setTimeout(() => process.exit(0), STDIN_TIMEOUT_MS);
  // A consumer that closes the pipe early would otherwise kill the process
  // with EPIPE, which the host reports as a hook error.
  process.stdout.on('error', () => {});
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', chunk => { input += chunk; });
  process.stdin.on('error', () => process.exit(0));
  process.stdin.on('end', () => {
    clearTimeout(timer);
    let out = '';
    try {
      out = main(input);
    } catch (e) {
      out = '';
    }
    // process.exit() can truncate a pipe write that hasn't flushed; setting
    // the code lets Node drain stdout and exit on its own.
    if (out) process.stdout.write(out);
    process.exitCode = 0;
  });
}

module.exports = { main };
