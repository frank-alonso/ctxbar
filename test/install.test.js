'use strict';
const assert = require('assert');
const { describe, it } = require('./harness');
const inst = require('../bin/ctxbar');

describe('isOwnCommand', () => {
  it('recognises its own hooks', () => {
    assert.strictEqual(inst.isOwnCommand('node /home/u/.npm/ctxbar/hooks/ctxbar-statusline.js'), true);
    assert.strictEqual(inst.isOwnCommand('node /x/hooks/ctxbar-monitor.js'), true);
  });
  it('does not claim someone else\'s status line', () => {
    assert.strictEqual(inst.isOwnCommand('~/.claude/statusline.sh'), false);
    assert.strictEqual(inst.isOwnCommand('starship prompt'), false);
    assert.strictEqual(inst.isOwnCommand(undefined), false);
  });
});

describe('quote (posix)', () => {
  const q = p => inst.quote(p, 'linux');

  it('leaves a clean path alone', () => {
    assert.strictEqual(q('/usr/bin/node'), '/usr/bin/node');
  });
  it('quotes a path containing spaces', () => {
    assert.strictEqual(q('/Program Files/node.exe'), '"/Program Files/node.exe"');
  });
  it('escapes characters the shell would otherwise expand', () => {
    assert.ok(q('/a$b/node').indexOf('\\$') !== -1);
    assert.ok(q('/a`b/node').indexOf('\\`') !== -1);
    assert.ok(q('/a"b/node').indexOf('\\"') !== -1);
  });
});

describe('quote (windows)', () => {
  const q = p => inst.quote(p, 'win32');

  it('never escapes backslashes — cmd treats them as separators', () => {
    assert.strictEqual(q('C:\\Program Files\\nodejs\\node.exe'), '"C:\\Program Files\\nodejs\\node.exe"');
  });
  it('leaves a UNC path\'s leading pair intact', () => {
    // Doubling these resolves somewhere else entirely and the hook never loads.
    const unc = '\\\\wsl.localhost\\Ubuntu\\home\\frank\\hooks\\ctxbar-statusline.js';
    assert.strictEqual(q(unc), unc);
    assert.strictEqual(q(unc).indexOf('\\\\\\\\'), -1);
  });
  it('leaves a space-free path unquoted', () => {
    assert.strictEqual(q('C:\\nodejs\\node.exe'), 'C:\\nodejs\\node.exe');
  });
  it('flags a percent sign, which cmd expands even inside quotes', () => {
    assert.strictEqual(inst.hasUnquotablePercent('C:\\a%b\\node.exe', 'win32'), true);
    assert.strictEqual(inst.hasUnquotablePercent('/a%b/node', 'linux'), false);
  });
});

describe('upsertMonitorHook', () => {
  it('adds a PostToolUse entry to empty settings', () => {
    const s = {};
    inst.upsertMonitorHook(s);
    assert.strictEqual(s.hooks.PostToolUse.length, 1);
    assert.ok(inst.isOwnCommand(s.hooks.PostToolUse[0].hooks[0].command));
  });

  it('is idempotent — a second install does not stack duplicates', () => {
    const s = {};
    inst.upsertMonitorHook(s);
    inst.upsertMonitorHook(s);
    inst.upsertMonitorHook(s);
    assert.strictEqual(s.hooks.PostToolUse.length, 1);
  });

  it('preserves unrelated hooks belonging to the user', () => {
    const s = {
      hooks: {
        PostToolUse: [{ matcher: 'Edit', hooks: [{ type: 'command', command: 'my-formatter' }] }],
        PreToolUse: [{ matcher: '*', hooks: [{ type: 'command', command: 'my-guard' }] }],
      },
    };
    inst.upsertMonitorHook(s);
    assert.strictEqual(s.hooks.PostToolUse.length, 2);
    assert.strictEqual(s.hooks.PostToolUse[0].hooks[0].command, 'my-formatter');
    assert.strictEqual(s.hooks.PreToolUse.length, 1);
  });
});

describe('removeOwnHooks', () => {
  it('removes only its own entry', () => {
    const s = { hooks: { PostToolUse: [{ matcher: 'Edit', hooks: [{ command: 'my-formatter' }] }] } };
    inst.upsertMonitorHook(s);
    inst.removeOwnHooks(s);
    assert.strictEqual(s.hooks.PostToolUse.length, 1);
    assert.strictEqual(s.hooks.PostToolUse[0].hooks[0].command, 'my-formatter');
  });

  it('prunes the empty event and hooks objects it leaves behind', () => {
    const s = {};
    inst.upsertMonitorHook(s);
    inst.removeOwnHooks(s);
    assert.strictEqual(s.hooks, undefined);
  });

  it('is a no-op on settings it never touched', () => {
    const s = { hooks: { PreToolUse: [{ matcher: '*', hooks: [{ command: 'x' }] }] } };
    assert.doesNotThrow(() => inst.removeOwnHooks(s));
    assert.strictEqual(s.hooks.PreToolUse.length, 1);
  });
});

describe('parseArgs', () => {
  it('defaults to a global install with the monitor on', () => {
    const a = inst.parseArgs(['node', 'ctxbar', 'install']);
    assert.strictEqual(a.command, 'install');
    assert.strictEqual(a.scope, 'global');
    assert.strictEqual(a.monitor, true);
  });
  it('reads the local and no-monitor flags', () => {
    const a = inst.parseArgs(['node', 'ctxbar', 'install', '--local', '--no-monitor']);
    assert.strictEqual(a.scope, 'local');
    assert.strictEqual(a.monitor, false);
  });
  it('falls back to help with no command', () => {
    assert.strictEqual(inst.parseArgs(['node', 'ctxbar']).command, 'help');
  });
});

describe('settingsPathFor', () => {
  it('points local installs at the project .claude directory', () => {
    assert.ok(inst.settingsPathFor('local', '/proj').indexOf('.claude') !== -1);
  });
});

describe('readSettings hardening', () => {
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctxbar-settings-'));
  const at = name => path.join(dir, name);

  it('treats a missing file as empty settings', () => {
    assert.deepStrictEqual(inst.readSettings(at('nope.json')), {});
  });

  it('treats a zero-byte file as empty rather than refusing to install', () => {
    fs.writeFileSync(at('empty.json'), '');
    assert.deepStrictEqual(inst.readSettings(at('empty.json')), {});
    fs.writeFileSync(at('blank.json'), '  \n\t ');
    assert.deepStrictEqual(inst.readSettings(at('blank.json')), {});
  });

  it('refuses a JSON array instead of silently installing nothing', () => {
    // typeof [] === 'object', so a laxer check would assign our keys to the
    // array and let JSON.stringify drop them — reporting success, changing nothing.
    fs.writeFileSync(at('array.json'), '[{"keep":"me"}]');
    assert.throws(() => inst.readSettings(at('array.json')), /array/i);
  });

  it('refuses unparseable JSON rather than overwriting it', () => {
    fs.writeFileSync(at('bad.json'), '{ not json');
    assert.throws(() => inst.readSettings(at('bad.json')), /not valid JSON/);
  });

  it('reports a filesystem error as a filesystem error, not a JSON error', () => {
    fs.mkdirSync(at('adir.json'));
    assert.throws(() => inst.readSettings(at('adir.json')), /cannot read/);
  });

  it('passes an ordinary settings object straight through', () => {
    fs.writeFileSync(at('good.json'), '{"model":"opus","permissions":{"allow":[]}}');
    assert.strictEqual(inst.readSettings(at('good.json')).model, 'opus');
  });
});

describe('writeSettings', () => {
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctxbar-write-'));

  it('backs up an existing file once, keeping the original contents', () => {
    const file = path.join(dir, 'settings.json');
    fs.writeFileSync(file, '{"original":true}\n');
    inst.writeSettings(file, { replaced: true });
    assert.strictEqual(JSON.parse(fs.readFileSync(file, 'utf8')).replaced, true);
    assert.strictEqual(JSON.parse(fs.readFileSync(file + '.bak', 'utf8')).original, true);

    // A second write must not overwrite the pristine backup with our own output.
    inst.writeSettings(file, { replaced: 'again' });
    assert.strictEqual(JSON.parse(fs.readFileSync(file + '.bak', 'utf8')).original, true);
  });

  it('leaves no temp file behind', () => {
    const file = path.join(dir, 'clean.json');
    inst.writeSettings(file, { a: 1 });
    assert.strictEqual(fs.existsSync(file + '.ctxbar.tmp'), false);
  });

  it('creates the parent directory when it does not exist', () => {
    const file = path.join(dir, 'nested', 'deep', 'settings.json');
    inst.writeSettings(file, { a: 1 });
    assert.strictEqual(fs.existsSync(file), true);
  });
});

describe('missingCommandPaths', () => {
  it('reports a hook path that no longer exists', () => {
    const missing = inst.missingCommandPaths('/usr/bin/node /gone/hooks/ctxbar-statusline.js');
    assert.ok(missing.indexOf('/gone/hooks/ctxbar-statusline.js') !== -1);
  });
  it('ignores bare words that are resolved from PATH', () => {
    assert.deepStrictEqual(inst.missingCommandPaths('node'), []);
  });
  it('handles quoted paths containing spaces', () => {
    const missing = inst.missingCommandPaths('"/no such/node" "/no such/hook.js"');
    assert.strictEqual(missing.length, 2);
  });
});

describe('settingsPathFor scopes', () => {
  it('sends a local install to the personal, uncommitted file', () => {
    assert.ok(/settings\.local\.json$/.test(inst.settingsPathFor('local', '/proj')));
  });
  it('sends --shared to the committed file', () => {
    assert.ok(/[/\\]settings\.json$/.test(inst.settingsPathFor('shared', '/proj')));
  });
  it('reads the shared flag from argv', () => {
    assert.strictEqual(inst.parseArgs(['n', 'c', 'install', '--shared']).scope, 'shared');
  });
});
