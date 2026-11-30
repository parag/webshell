const test = require('node:test');
const assert = require('node:assert');
const { cleanLabel, parseLabels, LABEL_MAX } = require('../lib/labels');

test('cleanLabel keeps free text and tidies spaces', () => {
  assert.strictEqual(cleanLabel('  Fix   login bug #42 '), 'Fix login bug #42');
  assert.strictEqual(cleanLabel('<b>bold</b> & "quotes"'), '<b>bold</b> & "quotes"');
});

test('cleanLabel drops line breaks and control characters, caps the length', () => {
  const bell = String.fromCharCode(7);
  assert.strictEqual(cleanLabel(['one', 'two' + bell].join('\n')), 'one two');
  assert.strictEqual(Array.from(cleanLabel('😀'.repeat(200))).length, LABEL_MAX);
  for (const v of [undefined, null, 7, {}, ['a']]) assert.strictEqual(cleanLabel(v), '');
});

test('parseLabels drops bad names, empty labels and broken JSON', () => {
  assert.deepStrictEqual(
    parseLabels(JSON.stringify({ 'web--one': ' Deploy ', 'bad name': 'x', 'web--two': '', 'web--three': 5 })),
    { 'web--one': 'Deploy' });
  assert.deepStrictEqual(parseLabels('not json'), {});
  assert.deepStrictEqual(parseLabels('[1,2]'), {});
  assert.deepStrictEqual(parseLabels(null), {});
});
