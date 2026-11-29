const test = require('node:test');
const assert = require('node:assert');
const { cleanMachineName, defaultMachineName, MAX_LEN } = require('../lib/machine-name');

test('cleanMachineName keeps a normal name and trims it', () => {
  assert.strictEqual(cleanMachineName('  MacMini  '), 'MacMini');
  assert.strictEqual(cleanMachineName('Home   Mac mini'), 'Home Mac mini');
  assert.strictEqual(cleanMachineName('ऑफिस 🖥️'), 'ऑफिस 🖥️');
});

test('cleanMachineName drops line breaks and control characters', () => {
  const bell = String.fromCharCode(7);
  const lineSep = String.fromCharCode(0x2028);
  assert.strictEqual(cleanMachineName(['Mac', 'Mini\t1' + bell, 'a' + lineSep + 'b'].join('\n')), 'Mac Mini 1 a b');
  assert.strictEqual(cleanMachineName(String.fromCharCode(0, 27)), '');
});

test('cleanMachineName caps the length without splitting an emoji', () => {
  assert.strictEqual(cleanMachineName('x'.repeat(100)).length, MAX_LEN);
  const out = cleanMachineName('😀'.repeat(100));
  assert.strictEqual(Array.from(out).length, MAX_LEN);
  assert.strictEqual(out, '😀'.repeat(MAX_LEN));
});

test('cleanMachineName returns empty for anything that is not text', () => {
  for (const v of [undefined, null, 5, {}, ['a']]) assert.strictEqual(cleanMachineName(v), '');
});

test('defaultMachineName is the host name without its domain', () => {
  assert.strictEqual(defaultMachineName('Parags-Mac-mini.local'), 'Parags-Mac-mini');
  assert.strictEqual(defaultMachineName('ip-10-0-0-5.ec2.internal'), 'ip-10-0-0-5');
  assert.strictEqual(defaultMachineName(''), 'webshell');
});
