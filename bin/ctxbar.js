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
 * Quote a path for a shell command string. Settings commands are run through a
 * shell, so a space in the install path would otherwise split into two
 * arguments.
 *
 * The two shells disagree about backslashes, and getting this wrong is silent:
 * cmd.exe treats `\` as an ordinary path separator, so escaping it there
 * doubles every separator in a Windows path. On a drive-letter path Win32
 * collapses the repeats and it happens to survive; on a UNC path
 * (`\\wsl.localhost\...`, a mapped share) the doubled leading pair resolves
 * somewhere else entirely and the hook never loads.
 */
function quote(p, platform) {
  if ((platform || process.platform) === 'win32') {
    // cmd.exe has no escape character inside quotes — quoting is all we have.
    return /\s/.test(p) ? `"${p}"` : p;
  }
  return /[\s"'$`\\]/.test(p) ? `"${p.replace(/(["$`\\])/g, '\\$1')}"` : p;
}

/**
 * cmd.exe expands %VAR% inside quotes and cannot be told not to, so a path
 * containing % cannot be embedded safely. Warn rather than write a command
 * that will mangle itself.
 */
function hasUnquotablePercent(p, platform) {
  return (platform || process.platform) === 'win32' && p.indexOf('%') !== -1;
}

function hookCommand(hookPath) {
  return `${quote(process.execPath)} ${quote(hookPath)}`;
}

/** Global config dir, honouring CLAUDE_CONFIG_DIR. */
function globalConfigDir() {
  return process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
}

/**
 * `.claude/settings.json` is the checked-in, team-shared file. What we write
 * is an absolute path to a node binary and a hook on this machine, which is
 * useless to a teammate and actively broken once committed — so a local
 * install goes to settings.local.json unless --shared is asked for by name.
 */
function settingsPathFor(scope, cwd) {
  if (scope === 'shared') return path.join(cwd, '.claude', 'settings.json');
  if (scope === 'local') return path.join(cwd, '.claude', 'settings.local.json');
  return path.join(globalConfigDir(), 'settings.json');
}

function readSettings(file) {
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (e) {
    if (e && e.code === 'ENOENT') return {};
    // Permission trouble and "this is a directory" are not JSON problems, and
    // telling the user to fix their JSON would send them hunting for nothing.
    throw new Error(`cannot read ${file}: ${e.message}`);
  }

  // A zero-byte settings.json is a common, harmless state — refusing to
  // install into it would be obnoxious.
  if (!raw.trim()) return {};

  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (e) {
    // A settings file that exists but won't parse is a user problem we must
    // not paper over — overwriting it would destroy their configuration.
    throw new Error(`${file} exists but is not valid JSON. Fix or move it, then re-run.`);
  }

  // typeof [] === 'object', and assigning our keys to an array would let
  // JSON.stringify quietly drop them: install would report success and change
  // nothing. Refuse instead.
  if (Array.isArray(parsed)) {
    throw new Error(`${file} contains a JSON array, not an object. Fix or move it, then re-run.`);
  }
  return parsed && typeof parsed === 'object' ? parsed : {};
}

/**
 * Replace the settings file without ever leaving it half-written. This is
 * someone's live editor configuration: a crash or a full disk partway through
 * a truncating write would take the whole thing out, so the new content lands
 * in a sibling temp file first and is moved into place by rename, which is
 * atomic on both platforms. A one-time .bak alongside it covers the rest.
 */
function writeSettings(file, settings) {
  fs.mkdirSync(path.dirname(file), { recursive: true });

  if (fs.existsSync(file)) {
    const backup = `${file}.bak`;
    if (!fs.existsSync(backup)) {
      try {
        fs.copyFileSync(file, backup);
      } catch (e) { /* a backup we could not take must not block the install */ }
    }
  }

  const tmp = `${file}.ctxbar.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(settings, null, 2) + '\n');
  fs.renameSync(tmp, file);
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

/**
 * Pull the quoted or bare path-looking tokens out of a stored command string
 * and report which no longer exist on disk.
 */
function missingCommandPaths(command) {
  const tokens = String(command).match(/"[^"]+"|\S+/g) || [];
  const missing = [];
  for (const token of tokens) {
    const candidate = token.replace(/^"|"$/g, '').replace(/\\(["$`\\])/g, '$1');
    if (!/[\\/]/.test(candidate)) continue;   // a bare word like `node` on PATH
    if (!fs.existsSync(candidate)) missing.push(candidate);
  }
  return missing;
}

function install(opts) {
  const file = settingsPathFor(opts.scope, opts.cwd);
  const settings = readSettings(file);

  console.log(`\n${c.bold}ctxbar${c.reset} → ${file}\n`);

  for (const p of [process.execPath, STATUSLINE_HOOK, MONITOR_HOOK]) {
    if (hasUnquotablePercent(p)) {
      warn(`Path contains "%", which cmd.exe expands even inside quotes: ${p}`);
      info('The hook may fail to load. Consider installing somewhere without a percent sign.');
    }
  }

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
  // Compaction counts climb down the rows too, so every band of that segment
  // shows up (it only appears in the line when 'compactions' is a segment).
  const compactionsAt = [0, 0, 0, 1, 1, 2, 2, 3, 4];
  [100, 90, 70, 55, 45, 30, 20, 10, 4].forEach((remaining, row) => {
    const now = Math.floor(Date.now() / 1000);
    const line = renderStatusline({
      model: { display_name: 'Claude Opus 5' },
      workspace: { current_dir: opts.cwd },
      cost: { total_cost_usd: 2.4 * ((100 - remaining) / 100), total_duration_ms: 2700000 },
      rate_limits: {
        five_hour: { used_percentage: 100 - remaining, resets_at: now + 7200 },
        seven_day: { used_percentage: (100 - remaining) / 2, resets_at: now + 259200 },
      },
      context_window: {
        remaining_percentage: remaining,
        context_window_size: 1000000,
        total_input_tokens: Math.round(((100 - remaining) / 100) * 1000000),
      },
    }, config, {
      cwd: opts.cwd, env: process.env, now, getBranch: () => 'main',
      compactions: { auto: compactionsAt[row], manual: 0, lastAt: now - 1800, lastPreTokens: null },
    });
    console.log(`  ${c.dim}${String(remaining).padStart(3)}% left${c.reset}  ${line}`);
  });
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
  if (sl && isOwnCommand(sl)) {
    ok('status line installed');
    // Both hooks fail silently by design, so a command pointing at a binary or
    // script that no longer exists looks exactly like "no status line" —
    // which is precisely what happens after an npx cache prune or an nvm
    // version switch. Check it here, where we are allowed to complain.
    for (const missing of missingCommandPaths(sl)) {
      console.log(`  ${c.red}✗${c.reset} command references a path that no longer exists: ${missing}`);
      info('Re-run install to point it at the current location.');
    }
  } else if (sl) {
    warn(`status line points elsewhere: ${sl}`);
  } else {
    warn('status line not configured');
  }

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
  ctxbar install [options]     Wire up the status line and monitor
  ctxbar uninstall [options]   Remove them again
  ctxbar preview               Show the bar at several usage levels
  ctxbar doctor                Report what is currently installed

${c.yellow}Options:${c.reset}
  ${c.cyan}-g, --global${c.reset}     Install to the user config dir (default)
  ${c.cyan}-l, --local${c.reset}      Install to ./.claude/settings.local.json
  ${c.cyan}--shared${c.reset}         Install to ./.claude/settings.json (committed;
                   bakes machine-specific paths into a shared file)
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
    scope: args.includes('--shared') ? 'shared'
      : (args.includes('-l') || args.includes('--local')) ? 'local'
        : 'global',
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

module.exports = { run, parseArgs, isOwnCommand, quote, hasUnquotablePercent, readSettings, writeSettings, missingCommandPaths, upsertMonitorHook, removeOwnHooks, settingsPathFor };
