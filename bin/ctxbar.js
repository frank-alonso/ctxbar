#!/usr/bin/env node
'use strict';
// ctxbar installer.
//
// Wires the two hooks into a Claude Code settings.json, and takes them back
// out again. Everything it writes is tagged with an ownership marker so
// uninstall can tell its own entries from yours and leave yours alone.

const fs = require('fs');
const os = require('os');
const path = require('path');

const { resolveConfig } = require('../lib/config');
const { renderStatusline } = require('../lib/statusline');

const PKG_ROOT = path.resolve(__dirname, '..');
const STATUSLINE_HOOK = path.join(PKG_ROOT, 'hooks', 'ctxbar-statusline.js');
const MONITOR_HOOK = path.join(PKG_ROOT, 'hooks', 'ctxbar-monitor.js');

const c = {
  reset: '\x1b[0m', dim: '\x1b[2m', bold: '\x1b[1m',
  green: '\x1b[32m', yellow: '\x1b[33m', red: '\x1b[31m', cyan: '\x1b[36m',
};

const ok = m => console.log(`  ${c.green}✓${c.reset} ${m}`);
const warn = m => console.log(`  ${c.yellow}!${c.reset} ${m}`);
const info = m => console.log(`  ${c.dim}${m}${c.reset}`);

/** A command string is ours if it points at a hook inside a ctxbar install. */
function isOwnCommand(command) {
  return typeof command === 'string' && /ctxbar-(statusline|monitor)\.js/.test(command);
}

/**
 * Quote a path for a shell command string only when it needs it. Settings
 * commands are run through a shell, so a space in the install path would
 * otherwise split into two arguments.
 */
function quote(p) {
  return /[\s"'$`\\]/.test(p) ? `"${p.replace(/(["$`\\])/g, '\\$1')}"` : p;
}

function hookCommand(hookPath) {
  return `${quote(process.execPath)} ${quote(hookPath)}`;
}

/** Global config dir, honouring CLAUDE_CONFIG_DIR. */
function globalConfigDir() {
  return process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
}

function settingsPathFor(scope, cwd) {
  return scope === 'local'
    ? path.join(cwd, '.claude', 'settings.json')
    : path.join(globalConfigDir(), 'settings.json');
}

function readSettings(file) {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch (e) {
    if (e && e.code === 'ENOENT') return {};
    // A settings file that exists but won't parse is a user problem we must
    // not paper over — overwriting it would destroy their configuration.
    throw new Error(`${file} exists but is not valid JSON. Fix or move it, then re-run.`);
  }
}

function writeSettings(file, settings) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(settings, null, 2) + '\n');
}

/**
 * Add the PostToolUse entry, replacing any previous ctxbar entry rather than
 * stacking duplicates on repeat installs.
 */
function upsertMonitorHook(settings) {
  if (!settings.hooks || typeof settings.hooks !== 'object') settings.hooks = {};
  const events = Array.isArray(settings.hooks.PostToolUse) ? settings.hooks.PostToolUse : [];

  const pruned = events
    .map(entry => {
      if (!entry || !Array.isArray(entry.hooks)) return entry;
      return Object.assign({}, entry, {
        hooks: entry.hooks.filter(h => !(h && isOwnCommand(h.command))),
      });
    })
    .filter(entry => !entry || !Array.isArray(entry.hooks) || entry.hooks.length > 0);

  pruned.push({
    matcher: '*',
    hooks: [{ type: 'command', command: hookCommand(MONITOR_HOOK) }],
  });

  settings.hooks.PostToolUse = pruned;
}

function removeOwnHooks(settings) {
  if (!settings.hooks || !Array.isArray(settings.hooks.PostToolUse)) return false;
  const before = JSON.stringify(settings.hooks.PostToolUse);
  settings.hooks.PostToolUse = settings.hooks.PostToolUse
    .map(entry => {
      if (!entry || !Array.isArray(entry.hooks)) return entry;
      return Object.assign({}, entry, {
        hooks: entry.hooks.filter(h => !(h && isOwnCommand(h.command))),
      });
    })
    .filter(entry => !entry || !Array.isArray(entry.hooks) || entry.hooks.length > 0);

  if (settings.hooks.PostToolUse.length === 0) delete settings.hooks.PostToolUse;
  if (Object.keys(settings.hooks).length === 0) delete settings.hooks;
  return before !== JSON.stringify((settings.hooks && settings.hooks.PostToolUse) || []);
}

function install(opts) {
  const file = settingsPathFor(opts.scope, opts.cwd);
  const settings = readSettings(file);

  console.log(`\n${c.bold}ctxbar${c.reset} → ${file}\n`);

  const existing = settings.statusLine;
  if (existing && existing.command && !isOwnCommand(existing.command) && !opts.force) {
    warn(`A different status line is already configured:`);
    info(`  ${existing.command}`);
    info('Leaving it alone. Re-run with --force to replace it.');
  } else {
    settings.statusLine = { type: 'command', command: hookCommand(STATUSLINE_HOOK) };
    ok('Configured status line');
  }

  if (opts.monitor) {
    upsertMonitorHook(settings);
    ok('Registered context monitor (PostToolUse)');
  } else {
    removeOwnHooks(settings);
    info('Skipped context monitor (--no-monitor)');
  }

  writeSettings(file, settings);
  console.log(`\n${c.green}Done.${c.reset} Restart Claude Code, or run ${c.cyan}/hooks${c.reset} to reload.\n`);
}

function uninstall(opts) {
  const file = settingsPathFor(opts.scope, opts.cwd);
  let settings;
  try {
    settings = readSettings(file);
  } catch (e) {
    console.error(`  ${c.red}✗${c.reset} ${e.message}`);
    process.exitCode = 1;
    return;
  }

  console.log(`\n${c.bold}ctxbar${c.reset} ← ${file}\n`);
  let changed = false;

  if (settings.statusLine && isOwnCommand(settings.statusLine.command)) {
    delete settings.statusLine;
    ok('Removed status line');
    changed = true;
  }
  if (removeOwnHooks(settings)) {
    ok('Removed context monitor');
    changed = true;
  }

  if (!changed) {
    info('Nothing to remove.');
  } else {
    writeSettings(file, settings);
  }
  console.log('');
}

/** Render the bar at a spread of usage levels, using the real renderer. */
function preview(opts) {
  const config = resolveConfig({ dir: opts.cwd });
  console.log(`\n${c.bold}ctxbar preview${c.reset} ${c.dim}(width ${config.width}, thresholds ${config.thresholds.ok}/${config.thresholds.warn}/${config.thresholds.high})${c.reset}\n`);
  for (const remaining of [100, 90, 70, 55, 45, 35, 25, 18]) {
    const line = renderStatusline({
      model: { display_name: 'Claude Opus 5' },
      workspace: { current_dir: opts.cwd },
      context_window: {
        remaining_percentage: remaining,
        total_tokens: 1000000,
        current_usage: { input_tokens: Math.round((100 - remaining) / 100 * 1000000) },
      },
    }, config, { cwd: opts.cwd, env: process.env, getBranch: () => 'main' });
    console.log(`  ${c.dim}${String(remaining).padStart(3)}% left${c.reset}  ${line}`);
  }
  console.log('');
}

function doctor(opts) {
  const file = settingsPathFor(opts.scope, opts.cwd);
  console.log(`\n${c.bold}ctxbar doctor${c.reset}\n`);
  info(`settings: ${file}`);
  info(`node:     ${process.execPath} (${process.version})`);

  let settings = {};
  try {
    settings = readSettings(file);
  } catch (e) {
    console.log(`  ${c.red}✗${c.reset} ${e.message}`);
    process.exitCode = 1;
    return;
  }

  const sl = settings.statusLine && settings.statusLine.command;
  if (sl && isOwnCommand(sl)) ok('status line installed');
  else if (sl) warn(`status line points elsewhere: ${sl}`);
  else warn('status line not configured');

  const events = (settings.hooks && settings.hooks.PostToolUse) || [];
  const hasMonitor = events.some(e => e && Array.isArray(e.hooks) && e.hooks.some(h => h && isOwnCommand(h.command)));
  if (hasMonitor) ok('context monitor installed'); else warn('context monitor not installed');

  for (const p of [STATUSLINE_HOOK, MONITOR_HOOK]) {
    if (fs.existsSync(p)) ok(`hook present: ${path.basename(p)}`);
    else console.log(`  ${c.red}✗${c.reset} missing hook: ${p}`);
  }

  const config = resolveConfig({ dir: opts.cwd });
  info(`segments: ${config.segments.join(', ')}`);
  console.log('');
}

const USAGE = `
${c.bold}ctxbar${c.reset} — a context-window meter for the Claude Code status line

${c.yellow}Usage:${c.reset}
  npx ctxbar install [options]     Wire up the status line and monitor
  npx ctxbar uninstall [options]   Remove them again
  npx ctxbar preview               Show the bar at several usage levels
  npx ctxbar doctor                Report what is currently installed

${c.yellow}Options:${c.reset}
  ${c.cyan}-g, --global${c.reset}     Install to the user config dir (default)
  ${c.cyan}-l, --local${c.reset}      Install to ./.claude/settings.json
  ${c.cyan}--no-monitor${c.reset}     Status line only; skip the agent-facing warnings
  ${c.cyan}--force${c.reset}          Replace an existing third-party status line
  ${c.cyan}-h, --help${c.reset}       Show this message

${c.yellow}Configuration:${c.reset}
  Drop a ${c.cyan}.ctxbar.json${c.reset} in your project or home directory, or set
  ${c.cyan}CTXBAR_*${c.reset} environment variables. See the README.
`;

function parseArgs(argv) {
  const args = argv.slice(2);
  const command = args.find(a => !a.startsWith('-')) || 'help';
  return {
    command,
    scope: args.includes('-l') || args.includes('--local') ? 'local' : 'global',
    monitor: !args.includes('--no-monitor'),
    force: args.includes('--force'),
    help: args.includes('-h') || args.includes('--help'),
    cwd: process.cwd(),
  };
}

function run(argv) {
  const opts = parseArgs(argv);
  if (opts.help || opts.command === 'help') return console.log(USAGE);
  try {
    switch (opts.command) {
      case 'install': return install(opts);
      case 'uninstall': case 'remove': return uninstall(opts);
      case 'preview': return preview(opts);
      case 'doctor': return doctor(opts);
      default:
        console.error(`Unknown command: ${opts.command}`);
        console.log(USAGE);
        process.exitCode = 1;
    }
  } catch (e) {
    console.error(`  ${c.red}✗${c.reset} ${e.message}`);
    process.exitCode = 1;
  }
}

if (require.main === module) run(process.argv);

module.exports = { run, parseArgs, isOwnCommand, quote, upsertMonitorHook, removeOwnHooks, settingsPathFor };
