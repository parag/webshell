const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { parseProcessTable } = require('../lib/session-info');
const {
  parseLivePanes, findClaudeDescendant, sessionIdFromArgs, readClaudePidFile, describePane,
  reviveCommand, pickDir,
} = require('../lib/revive');

const ID = '9120c1a4-775c-4e69-b01f-914ff8a0ddfa';
const ID2 = '11111111-2222-3333-4444-555555555555';

test('parseLivePanes takes the active pane and keeps tabs in the folder', () => {
  const m = parseLivePanes([
    'web\t0\t1\t11\tzsh\t/a',
    'web\t1\t1\t13\tclaude\t/work/my\tdir',
    'idle\t1\t1\t14\tzsh\t/home',
  ].join('\n'));
  assert.deepStrictEqual(m.get('web'), { panePid: 13, command: 'claude', cwd: '/work/my\tdir' });
  assert.deepStrictEqual(m.get('idle'), { panePid: 14, command: 'zsh', cwd: '/home' });
});

test('sessionIdFromArgs reads --resume, -r and --session-id', () => {
  assert.strictEqual(sessionIdFromArgs(`claude --resume ${ID}`), ID);
  assert.strictEqual(sessionIdFromArgs(`claude -r ${ID} --verbose`), ID);
  assert.strictEqual(sessionIdFromArgs(`claude --session-id=${ID.toUpperCase()}`), ID);
  assert.strictEqual(sessionIdFromArgs('claude --resume'), null);
  assert.strictEqual(sessionIdFromArgs('claude --resume my-named-session'), null);
  assert.strictEqual(sessionIdFromArgs('claude'), null);
});

test('describePane prefers the pid file over the command line', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'revive-test-'));
  try {
    fs.writeFileSync(path.join(dir, '20.json'), JSON.stringify({ pid: 20, sessionId: ID2, cwd: '/proj' }));
    fs.writeFileSync(path.join(dir, '99.json'), JSON.stringify({ pid: 12345, sessionId: ID2, cwd: '/stale' }));
    fs.writeFileSync(path.join(dir, '98.json'), 'not json');
    const children = parseProcessTable([
      '  10     1 -zsh',
      `  20    10 claude --resume ${ID}`,
      '  30     1 -zsh',
      `  40    30 claude --resume ${ID}`,
      '  50     1 -zsh',
      '  60    50 vim notes.md',
    ].join('\n'));
    assert.deepStrictEqual(findClaudeDescendant(children, 10), { pid: 20, args: `claude --resume ${ID}` });
    assert.strictEqual(findClaudeDescendant(children, 50), null);

    assert.deepStrictEqual(describePane({ panePid: 10, command: 'zsh', cwd: '/pane' }, children, dir),
      { isClaude: true, claudeSessionId: ID2, cwd: '/proj' });
    // No pid file: fall back to the command line and the pane's folder.
    assert.deepStrictEqual(describePane({ panePid: 30, command: 'zsh', cwd: '/pane' }, children, dir),
      { isClaude: true, claudeSessionId: ID, cwd: '/pane' });
    assert.deepStrictEqual(describePane({ panePid: 50, command: 'vim', cwd: '/pane' }, children, dir),
      { isClaude: false, claudeSessionId: null, cwd: '/pane' });

    // A file whose pid does not match its name, or that is not JSON, is ignored.
    assert.strictEqual(readClaudePidFile(99, dir), null);
    assert.strictEqual(readClaudePidFile(98, dir), null);
    assert.strictEqual(readClaudePidFile(7, dir), null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('reviveCommand resumes the exact conversation when it is known', () => {
  assert.strictEqual(reviveCommand({ was_claude: 1, claude_session_id: ID }), `claude --resume ${ID}`);
  assert.strictEqual(reviveCommand({ was_claude: 1, claude_session_id: null }), 'claude --continue');
  // Never type anything that is not a plain id into the shell.
  assert.strictEqual(reviveCommand({ was_claude: 1, claude_session_id: 'x; rm -rf ~' }), 'claude --continue');
  assert.strictEqual(reviveCommand({ was_claude: 0, claude_session_id: ID }), null);
  assert.strictEqual(reviveCommand(undefined), null);
});

test('pickDir returns the first folder that still exists', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'revive-test-'));
  try {
    const file = path.join(dir, 'f');
    fs.writeFileSync(file, '');
    assert.strictEqual(pickDir([null, path.join(dir, 'gone'), file, dir, os.tmpdir()]), dir);
    assert.strictEqual(pickDir([null, path.join(dir, 'gone')]), os.homedir());
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
