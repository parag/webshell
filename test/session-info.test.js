const test = require('node:test');
const assert = require('node:assert');
const {
  parsePanes, parseProcessTable, isClaudeArgs, hasClaudeDescendant, summarizeScreen,
} = require('../lib/session-info');

const RULE = '─'.repeat(60);

test('parsePanes keeps the latest window activity and the active pane', () => {
  const out = [
    'web\t1\t100\t0\t1\t%1\t11\tzsh',
    'web\t1\t250\t1\t0\t%2\t12\tvim',
    'web\t1\t200\t1\t1\t%3\t13\tclaude',
    'idle\t0\t50\t1\t1\t%4\t14\tzsh',
  ].join('\n');
  const m = parsePanes(out);
  assert.deepStrictEqual(m.get('web'), { attached: true, activity: 250, paneId: '%3', panePid: 13, command: 'claude' });
  assert.strictEqual(m.get('idle').attached, false);
});

test('Claude detection by process tree', () => {
  const children = parseProcessTable([
    '  10     1 -zsh',
    '  20    10 claude --resume abc',
    '  30     1 -zsh',
    '  40    30 node /usr/lib/node_modules/@anthropic-ai/claude-code/cli.js',
    '  50     1 -zsh',
    '  60    50 vim notes-about-claude.md',
  ].join('\n'));
  assert.ok(hasClaudeDescendant(children, 10));
  assert.ok(hasClaudeDescendant(children, 30));
  assert.ok(!hasClaudeDescendant(children, 50));
  assert.ok(isClaudeArgs('/Users/x/.local/bin/claude'));
  assert.ok(!isClaudeArgs('claude-pilot serve'));
});

test('summarizeScreen cuts Claude input box and footer, detects busy', () => {
  const screen = [
    '⏺ Ran the tests',
    '  ⎿  12 passed',
    '',
    '⏺ All green. Next I will update the README.',
    '✻ Thinking… (12s · esc to interrupt)',
    RULE,
    '❯ ',
    RULE,
    '  ⏵⏵ bypass permissions on (shift+tab to cycle) · esc to interrupt',
    '',
  ].join('\n');
  const s = summarizeScreen(screen);
  assert.ok(s.claudeScreen);
  assert.ok(s.claudeBusy);
  assert.deepStrictEqual(s.lines, [
    '⏺ Ran the tests',
    '  ⎿  12 passed',
    '⏺ All green. Next I will update the README.',
    '✻ Thinking… (12s · esc to interrupt)',
  ]);
});

test('summarizeScreen: idle Claude', () => {
  const s = summarizeScreen(['⏺ Done.', RULE, '❯ ', RULE, '  ? for shortcuts'].join('\n'));
  assert.ok(s.claudeScreen);
  assert.ok(!s.claudeBusy);
  assert.deepStrictEqual(s.lines, ['⏺ Done.']);
});

test('summarizeScreen: plain shell keeps last 5 non-empty lines, truncates long ones', () => {
  const lines = ['a', '', 'b', 'c', 'd', 'e', 'f', 'x'.repeat(300), '$ ', '', ''];
  const s = summarizeScreen(lines.join('\n'));
  assert.ok(!s.claudeScreen);
  assert.strictEqual(s.lines.length, 5);
  assert.strictEqual(s.lines[0], 'd');
  assert.strictEqual(s.lines[3].length, 201);
  assert.strictEqual(s.lines[4], '$');
});
