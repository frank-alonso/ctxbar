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

describe('quote', () => {
  it('leaves a clean path alone', () => {
    assert.strictEqual(inst.quote('/usr/bin/node'), '/usr/bin/node');
  });
  it('quotes a path containing spaces', () => {
    assert.strictEqual(inst.quote('/Program Files/node.exe'), '"/Program Files/node.exe"');
  });
  it('escapes characters a shell would otherwise expand', () => {
    assert.ok(inst.quote('/a$b/node').indexOf('\\$') !== -1);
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
