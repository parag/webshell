const test = require('node:test');
const assert = require('node:assert');
const {
  normalizeMachineUrl, parseMachines, publicMachine, machineWsUrl, pickSession, pickSessions,
} = require('../lib/machines');

const TOKEN = 'a'.repeat(64);

test('normalizeMachineUrl keeps only the origin and defaults to https', () => {
  assert.strictEqual(normalizeMachineUrl(' mini.tail1234.ts.net/ '), 'https://mini.tail1234.ts.net');
  assert.strictEqual(normalizeMachineUrl('https://dev.example.com/some/path?x=1#y'), 'https://dev.example.com');
  assert.strictEqual(normalizeMachineUrl('http://127.0.0.1:3000/'), 'http://127.0.0.1:3000');
});

test('normalizeMachineUrl refuses other schemes, credentials and junk', () => {
  for (const v of ['ftp://x.com', 'file:///etc/passwd', 'https://user:pw@x.com', '', '   ', 'https://', null, 5, 'x'.repeat(400)]) {
    assert.strictEqual(normalizeMachineUrl(v), null, String(v));
  }
});

test('parseMachines drops malformed entries and duplicates', () => {
  const list = parseMachines(JSON.stringify([
    { id: 'aaaaaaaaaaaa', url: 'https://one.example.com/', name: ' Mini ', token: TOKEN, custom_name: true },
    { id: 'aaaaaaaaaaaa', url: 'https://dup.example.com' },
    { id: 'bbbbbbbbbbbb', url: 'https://two.example.com', token: 'has spaces' },
    { id: 'not-an-id', url: 'https://x.example.com' },
    { id: 'cccccccccccc', url: 'ftp://x.example.com' },
    'nonsense',
  ]));
  assert.deepStrictEqual(list, [
    { id: 'aaaaaaaaaaaa', url: 'https://one.example.com', name: 'Mini', token: TOKEN, custom_name: true },
    { id: 'bbbbbbbbbbbb', url: 'https://two.example.com', name: 'two.example.com', token: null, custom_name: false },
  ]);
  assert.deepStrictEqual(parseMachines('not json'), []);
  assert.deepStrictEqual(parseMachines('{}'), []);
});

test('publicMachine never includes the token', () => {
  const pub = publicMachine({ id: 'aaaaaaaaaaaa', url: 'https://one.example.com', name: 'Mini', token: TOKEN, custom_name: false });
  assert.deepStrictEqual(pub, { id: 'aaaaaaaaaaaa', name: 'Mini', url: 'https://one.example.com', signed_in: true });
  assert.ok(!JSON.stringify(pub).includes(TOKEN));
});

test('machineWsUrl points at the terminal socket with the right scheme', () => {
  assert.strictEqual(machineWsUrl({ url: 'https://one.example.com', token: TOKEN }, 'web--one'),
    `wss://one.example.com/ws?token=${TOKEN}&session=web--one`);
  assert.strictEqual(machineWsUrl({ url: 'http://127.0.0.1:3999', token: TOKEN }, 'web--one'),
    `ws://127.0.0.1:3999/ws?token=${TOKEN}&session=web--one`);
});

test('pickSession keeps known fields with the expected types', () => {
  const s = pickSession({
    tmux_name: 'web--one', name: 'one', label: ' Fix login ', project_id: 3, project_name: 'web',
    alive: 1, attached: 0, idle: 12, is_claude: true, claude_busy: 'yes', resumes_claude: 0,
    preview: ['a', 5, 'x'.repeat(400)], created_at: 100, secret: 'dropped', id: 9,
  });
  assert.strictEqual(s.label, 'Fix login');
  assert.strictEqual(s.alive, true);
  assert.strictEqual(s.claude_busy, true);
  assert.strictEqual(s.idle, 12);
  assert.strictEqual(s.preview.length, 2);
  assert.strictEqual(s.preview[1].length, 301);
  assert.ok(!('secret' in s) && !('id' in s));
});

test('pickSession refuses names that are not webshell sessions', () => {
  assert.strictEqual(pickSession({ tmux_name: 'no-double-dash' }), null);
  assert.strictEqual(pickSession({ tmux_name: 'a--b; rm -rf' }), null);
  assert.strictEqual(pickSession(null), null);
  assert.deepStrictEqual(pickSessions('nope'), []);
  assert.strictEqual(pickSessions([{ tmux_name: 'a--b' }, { tmux_name: 'bad' }]).length, 1);
  assert.strictEqual(pickSession({ tmux_name: 'a--b' }).project_name, 'a');
});
