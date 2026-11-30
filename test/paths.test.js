const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { parseCandidate, baseChain, resolveCandidates, indexCache } = require('../lib/paths');

function tree(files) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'paths-test-')));
  for (const [rel, body] of Object.entries(files)) {
    fs.mkdirSync(path.join(root, path.dirname(rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), body);
  }
  return root;
}

test('parseCandidate splits off a line number and refuses non-paths', () => {
  assert.deepStrictEqual(parseCandidate('src/app.js:42:7'), { rel: 'src/app.js', line: 42 });
  assert.deepStrictEqual(parseCandidate('src/app.js:42'), { rel: 'src/app.js', line: 42 });
  assert.deepStrictEqual(parseCandidate('send/draft.md'), { rel: 'send/draft.md', line: null });
  for (const v of ['https://example.com/a.md', 'folder/', '.', '..', '~', '', 5, null, 'x'.repeat(500), 'a' + String.fromCharCode(10) + 'b']) {
    assert.strictEqual(parseCandidate(v), null, String(v).slice(0, 30));
  }
});

test('baseChain walks up to, but not into, the home folder', () => {
  assert.deepStrictEqual(baseChain(['/home/u/work/proj/sub', '/home/u/work/proj'], '/home/u'),
    ['/home/u/work/proj/sub', '/home/u/work/proj', '/home/u/work']);
  assert.deepStrictEqual(baseChain(['/home/u'], '/home/u'), ['/home/u']);
  assert.deepStrictEqual(baseChain(['/srv/app/x', null, 'relative'], '/home/u'), ['/srv/app/x', '/srv/app']);
});

test('resolveCandidates finds files as written, in parent folders and deeper down', async () => {
  const root = tree({
    'README.md': 'top',
    'projects/zerodha/send/2026-11-30-email-DRAFT.md': 'draft',
    'projects/zerodha/notes.md': 'notes',
    'brain/server.js': 'code',
    'node_modules/pkg/send/2026-11-30-email-DRAFT.md': 'not this one',
    '.hidden/send/2026-11-30-email-DRAFT.md': 'nor this',
  });
  try {
    indexCache.clear();
    const cwd = path.join(root, 'brain');
    const found = await resolveCandidates([
      'server.js:12',                        // in the working folder, with a line
      'README.md',                           // in a parent folder
      'send/2026-11-30-email-DRAFT.md',      // the tail of a deeper path
      './projects/zerodha/notes.md',
      path.join(root, 'README.md'),          // absolute
      'send/missing.md', 'and/or', 'projects/zerodha', '../../etc/passwd-nope', 'https://x.y/README.md',
    ], [cwd, root], '/nonexistent-home');
    assert.deepStrictEqual(found['server.js:12'], { path: path.join(cwd, 'server.js'), name: 'server.js', line: 12 });
    assert.strictEqual(found['README.md'].path, path.join(root, 'README.md'));
    assert.strictEqual(found['send/2026-11-30-email-DRAFT.md'].path, path.join(root, 'projects/zerodha/send/2026-11-30-email-DRAFT.md'));
    assert.strictEqual(found['./projects/zerodha/notes.md'].path, path.join(root, 'projects/zerodha/notes.md'));
    assert.strictEqual(found[path.join(root, 'README.md')].path, path.join(root, 'README.md'));
    assert.strictEqual(Object.keys(found).length, 5);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('resolveCandidates picks the newest file when a tail matches several', async () => {
  const root = tree({ 'a/send/x.md': 'old', 'b/send/x.md': 'new', 'c/other/x.md': 'different tail' });
  try {
    indexCache.clear();
    const old = new Date(Date.now() - 3600 * 1000);
    fs.utimesSync(path.join(root, 'a/send/x.md'), old, old);
    const found = await resolveCandidates(['send/x.md'], [root], '/nonexistent-home');
    assert.strictEqual(found['send/x.md'].path, path.join(root, 'b/send/x.md'));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('resolveCandidates expands ~/ and never searches the whole home folder', async () => {
  const home = tree({ 'notes/todo.md': 'x', 'deep/down/secret.md': 'y' });
  try {
    indexCache.clear();
    const found = await resolveCandidates(['~/notes/todo.md', 'down/secret.md', 'todo.md'], [home], home);
    assert.deepStrictEqual(Object.keys(found), ['~/notes/todo.md']);
    assert.strictEqual(indexCache.size, 0);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});
