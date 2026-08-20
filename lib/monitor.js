'use strict';
// Decides whether the model should be told that context is running low, and
// what to tell it. Pure — the hook wrapper supplies the metrics it read and
// persists whatever sentinel comes back.

/**
 * Events whose output envelope may carry injected context. Hosts wire the same
 * script to several lifecycle events, and the ones that cannot accept injected
 * context reject the envelope outright, so this is an allowlist: anything not
 * named here, including a missing event name, stays silent.
 */
const INJECTION_EVENTS = Object.freeze(['PostToolUse', 'AfterTool']);

function supportsInjection(eventName) {
  return INJECTION_EVENTS.indexOf(String(eventName || '').trim()) !== -1;
}

/**
 * Advisory, never imperative. The model is told what is true and who to tell;
 * it is not ordered to abandon the user's work or to start writing handoff
 * files on its own initiative — that decision belongs to the user.
 */
function buildMessage(level, usedPct, remainingPct) {
  const facts = `Context ${level === 'critical' ? 'critical' : 'warning'}: ` +
    `${usedPct}% of the context window is used, ${remainingPct}% remains.`;
  if (level === 'critical') {
    return `${facts} Context is nearly exhausted. Tell the user now so they can decide how to ` +
      'proceed, and avoid starting new complex work. Do not autonomously write handoff or ' +
      'state files unless the user asks for them.';
  }
  return `${facts} Avoid unnecessary exploration or starting new complex work, and mention ` +
    'the low context to the user if you are mid-task.';
}

/**
 * @param {object|null} metrics - parsed bridge file
 * @param {object|null} sentinel - parsed debounce sentinel, or null if absent
 * @param {object} monitorOpts - resolved config.monitor
 * @param {boolean} [canInject] - whether this event can actually deliver the
 *        message. A suppressed emission must not spend the debounce credit.
 * @returns {{emit, level, message, sentinel, clearSentinel}}
 */
function decide(metrics, sentinel, monitorOpts, canInject) {
  const deliverable = canInject !== false;
  const quiet = { emit: false, level: 'none', message: '', sentinel: null, clearSentinel: false };
  if (!monitorOpts.enabled || !metrics) return quiet;

  const remaining = Number(metrics.remaining_percentage);
  if (!Number.isFinite(remaining)) return quiet;

  // Context recovered — compaction ran, or the user cleared the session. The
  // debounce state describes a conversation that no longer exists, and keeping
  // it would swallow the first warning of the next cycle, which is the one
  // most worth hearing.
  if (remaining > monitorOpts.warnRemaining) {
    return sentinel ? Object.assign({}, quiet, { clearSentinel: true }) : quiet;
  }

  const level = remaining <= monitorOpts.criticalRemaining ? 'critical' : 'warning';
  const prev = sentinel && typeof sentinel === 'object' ? sentinel : null;
  const callsSinceWarn = (prev && Number(prev.callsSinceWarn)) || 0;
  const next = { callsSinceWarn: callsSinceWarn + 1, lastLevel: (prev && prev.lastLevel) || null };

  // A first warning fires at once. After that we wait out the debounce, so a
  // long run of tool calls near the threshold doesn't bury the transcript —
  // except when severity climbs, which is exactly the moment worth interrupting.
  // An emission that a previous event could not deliver is still owed, and
  // delivering it is not subject to the debounce — the debounce limits how
  // often we speak, not whether an undelivered message ever arrives.
  const owed = Boolean(prev && prev.owed);

  const escalated = level === 'critical' && next.lastLevel === 'warning';
  if (prev && !owed && next.callsSinceWarn < monitorOpts.debounceCalls && !escalated) {
    return { emit: false, level: 'none', message: '', sentinel: next, clearSentinel: false };
  }

  // We would speak, but this event cannot carry the message. Advance the
  // counter rather than resetting it, so the emission is still owed and the
  // next event that can inject delivers it.
  if (!deliverable) {
    return {
      emit: false,
      level: 'none',
      message: '',
      sentinel: Object.assign({}, next, { owed: true }),
      clearSentinel: false,
    };
  }

  const usedPct = Number.isFinite(Number(metrics.used_pct))
    ? Number(metrics.used_pct)
    : Math.max(0, Math.min(100, Math.round(100 - remaining)));

  return {
    emit: true,
    level,
    message: buildMessage(level, usedPct, Math.round(remaining)),
    sentinel: { callsSinceWarn: 0, lastLevel: level, owed: false },
    clearSentinel: false,
  };
}

module.exports = { decide, buildMessage, supportsInjection, INJECTION_EVENTS };
