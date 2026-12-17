'use strict';
// Composes the full status line from segments. Pure: takes the host's payload
// plus resolved options, returns a string. All I/O lives in the hook wrapper,
// except the optional git branch lookup, which is injected.

const path = require('path');
const { renderMeter } = require('./meter');
const { renderLimits, renderSession } = require('./usage');
const { renderCompactions } = require('./compactions');

const DIM = '\x1b[2m';
const RESET = '\x1b[0m';

/** Shorten the host's model label: 'Claude Opus 5 (1M context)' -> 'Opus 5'. */
function compactModelName(displayName) {
  if (!displayName || typeof displayName !== 'string') return 'Claude';
  return displayName
    .replace(/\s*\([^)]*\)\s*/g, ' ')   // drop parenthetical qualifiers
    .replace(/^Claude\s+/i, '')
    .trim() || 'Claude';
}

function dim(text, useColor) {
  return useColor ? `${DIM}${text}${RESET}` : text;
}

/**
 * Render one named segment, or '' if it has nothing to say. Unknown names
 * render empty rather than throwing — a typo in config should cost you a
 * segment, not the whole line.
 */
function renderSegment(name, input, opts, ctx) {
  const env = (ctx && ctx.env) || process.env;
  switch (name) {
    case 'model':
      return dim(compactModelName(input.model && input.model.display_name), opts.color);
    case 'dir': {
      const cwd = (input.workspace && input.workspace.current_dir) || (ctx && ctx.cwd) || '';
      return cwd ? dim(path.basename(cwd), opts.color) : '';
    }
    case 'branch': {
      const branch = ctx && typeof ctx.getBranch === 'function' ? ctx.getBranch() : '';
      return branch ? dim(branch, opts.color) : '';
    }
    case 'context':
      return renderMeter(input, opts, env, ctx);
    case 'limits':
      return renderLimits(input, opts, ctx && ctx.now);
    case 'session':
      return renderSession(input, opts);
    case 'compactions':
      return renderCompactions(ctx && ctx.compactions, opts, ctx && ctx.now);
    default:
      return '';
  }
}

/**
 * Build the line from `opts.segments`, dropping empties so a missing git
 * branch or absent context payload doesn't leave a dangling separator.
 */
function renderStatusline(input, opts, ctx) {
  const data = input && typeof input === 'object' ? input : {};
  const segments = Array.isArray(opts.segments) && opts.segments.length
    ? opts.segments
    : ['model', 'dir', 'context', 'compactions'];
  const rendered = segments
    .map(name => renderSegment(name, data, opts, ctx))
    .filter(s => typeof s === 'string' && s.length > 0);
  return rendered.join(opts.separator || ' │ ');
}

module.exports = { renderStatusline, renderSegment, compactModelName };
