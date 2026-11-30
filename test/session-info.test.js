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

// --- "last updated" = when the text changed, not when tmux saw output ---
const { contentText, sameContent, noteContent } = require('../lib/session-info');

function claudeScreen(width, bodyLines, footer = '  ? for shortcuts') {
  const rule = '─'.repeat(width);
  return [...bodyLines, rule, '❯ ', rule, footer, '', ''].join('\n');
}

test('a redraw at another width/height gives the same key', () => {
  const wide = claudeScreen(160, [
    'older output that scrolled up',
    '⏺ I updated the outreach list and sent the first batch of ten emails to the leads you approved.',
    '  ⎿  10 sent, 0 failed',
  ]);
  // Same text re-wrapped by the program at 90 columns (the older line is still in
  // the scrollback that is captured with the screen).
  const narrow = claudeScreen(90, [
    'older output that',
    'scrolled up',
    '⏺ I updated the outreach list and sent the first batch of ten',
    '  emails to the leads you approved.',
    '  ⎿  10 sent, 0 failed',
  ]);
  assert.ok(sameContent(summarizeScreen(wide).text, summarizeScreen(narrow).text));
});

test('a shorter window showing less of a long output gives the same key', () => {
  const tail = Array.from({ length: 12 }, (_, i) => `  line ${i}: processed lead batch item number ${i} ok`);
  const tall = claudeScreen(100, ['header that only the tall window shows', ...tail]);
  const short = claudeScreen(60, tail.slice(4));
  assert.ok(sameContent(summarizeScreen(tall).text, summarizeScreen(short).text));
});

test('new output or a ticking counter is a change; typing in the input box is not', () => {
  const txt = body => summarizeScreen(claudeScreen(80, body)).text;
  const a = txt(['⏺ Working on it', '✻ Thinking… (12s · esc to interrupt)']);
  const b = txt(['⏺ Working on it', '✻ Thinking… (13s · esc to interrupt)']);
  const c = txt(['⏺ Working on it', '⏺ Done.']);
  assert.ok(!sameContent(a, b));
  assert.ok(!sameContent(a, c));
  const typed = summarizeScreen(claudeScreen(80, ['⏺ Working on it', '⏺ Done.']).replace('❯ ', '❯ hello')).text;
  assert.ok(sameContent(typed, c));
  assert.strictEqual(contentText(['a b', '─────']), contentText(['ab']));
});

test('output printed below an old Claude frame (Claude exited) is not hidden', () => {
  const screen = claudeScreen(80, ['⏺ Done.']).trimEnd() + '\n^C\n$ echo hi\nhi\n$ ls\nfile-a  file-b\n$';
  const s = summarizeScreen(screen);
  assert.ok(!s.claudeScreen);
  assert.deepStrictEqual(s.lines.slice(-2), ['file-a  file-b', '$']);
});

test('noteContent: seeds from tmux, keeps time on same key, moves on change', () => {
  const name = 'test-' + Math.random();
  const t1 = 'x'.repeat(100) + 'first state of the screen';
  const t2 = 'x'.repeat(100) + 'second state of the screen';
  assert.strictEqual(noteContent(name, t1, 1000, 5000), 1000);  // first sight: tmux time
  assert.strictEqual(noteContent(name, t1, 4900, 5100), 1000);  // tmux bumped by a redraw, text same
  assert.strictEqual(noteContent(name, t2, 5200, 5200), 5200);  // text changed
  assert.strictEqual(noteContent(name + 'x', t1, 0, 7000), 7000); // no tmux time: now
});

test('summarizeScreen recognises the input box of a named session', () => {
  // Claude Code writes the session name into the top rule of the input box.
  const top = '─'.repeat(60) + ' Zerodha Onboarding ─';
  const body = ['⏺ Ran the tests', '  ⎿  12 passed', '⏺ All green and nothing else to report here.'];
  const frame = footer => [...body, '', top, '❯ ', RULE, footer].join('\n');
  const idle = summarizeScreen(frame('  ⏵⏵ bypass permissions on (shift+tab to cycle) · ← 1 agent'));
  assert.ok(idle.claudeScreen);
  assert.ok(!idle.claudeBusy);
  assert.deepStrictEqual(idle.lines, body);
  // The footer and the name are not content: a footer that changes is not activity.
  const other = summarizeScreen(frame('  ⏵⏵ bypass permissions on (shift+tab to cycle) · ← 3 agents'));
  assert.strictEqual(other.text, idle.text);
  assert.ok(!idle.text.includes('Zerodha'));
  assert.ok(summarizeScreen(frame('  ⏵⏵ bypass permissions on · esc to interrupt')).claudeBusy);
  // Ordinary text with dashes in it is still text.
  assert.ok(!summarizeScreen(['a', '-'.repeat(40) + ' not a rule -', '❯ x', RULE, 'f'].join('\n')).claudeScreen);
});
