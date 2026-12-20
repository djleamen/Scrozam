const test = require('node:test');
const assert = require('node:assert');
const { logSafe } = require('./logSafe');

test('replaces line breaks so a value cannot forge log lines', () => {
    assert.strictEqual(logSafe('Song\nFAKE LOG LINE'), 'Song FAKE LOG LINE');
    assert.strictEqual(logSafe('a\r\nb'), 'a  b');
});

test('leaves ordinary text alone and converts non-strings', () => {
    assert.strictEqual(logSafe('Bohemian Rhapsody'), 'Bohemian Rhapsody');
    assert.strictEqual(logSafe(1001), '1001');
});
