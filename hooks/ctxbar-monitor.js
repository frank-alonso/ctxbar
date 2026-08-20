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
const { readBridge, isStale, readSentinel, writeSentinel } = require('../lib/bridge');
const { decide, supportsInjection } = require('../lib/monitor');

const STDIN_TIMEOUT_MS = 10000;

function main(raw) {
  let data;
  try {
    data = JSON.parse(raw);
  } catch (e) {
    return '';
  }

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

  const result = decide(metrics, readSentinel(sessionId), opts.monitor);

  // The debounce counter advances whether or not we speak, so persist it
  // before deciding to stay quiet.
  if (result.sentinel) writeSentinel(sessionId, result.sentinel);
  if (!result.emit) return '';

  // Only the context-injection events accept this envelope; on any other
  // event the counter above has still been updated, but we say nothing.
  const eventName = (data.hook_event_name || '').trim();
  if (!supportsInjection(eventName)) return '';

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
    if (out) process.stdout.write(out);
    process.exit(0);
  });
}

module.exports = { main };
