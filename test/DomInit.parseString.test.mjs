import assert from 'node:assert/strict';
import test from 'node:test';
import { DomInit } from '../src/index.js';

const parse = value => DomInit.parseString(value);

test('arrows accept bare, empty and multiline parameter lists', async () => {
    assert.equal(parse('x => x + 1')(2), 3);
    assert.equal(parse('  () => 42  ')(), 42);
    assert.equal(parse('(x,\n  y)\t=>\n{ return x + y; }')(2, 3), 5);
    assert.deepEqual(parse('x => ({ x })')(7), { x: 7 });
    assert.equal(await parse('async x => x * 2')(3), 6);
    assert.equal(parse('// note\n(x) => x + 2')(3), 5);
    assert.equal(parse('// note\n  x => x + 2')(3), 5);
});

test('ordinary functions and event bodies retain their behavior', () => {
    assert.equal(parse('function (x) { return x + 1; }')(2), 3);
    assert.equal(parse('function(x = Math.max(2, 3)) {\n return x;\n}')(), 3);
    assert.equal(parse('// note\nfunction(x) { return x * 2; }')(4), 8);
    assert.equal(parse('return this.count;').call({ count: 4 }), 4);
    assert.deepEqual(parse('({})'), '({})');
    assert.equal(parse('function() {'), 'function() {');
});

test('non-functions keep the same parse and fallback behavior', () => {
    assert.deepEqual(parse('{width: 10, height: 20}'), { width: 10, height: 20 });
    assert.deepEqual(parse('[true, 2, "a"]'), [true, 2, 'a']);
    assert.equal(parse('  42 '), 42);
    assert.equal(parse('false'), false);
    assert.equal(parse('null'), null);
    assert.equal(parse('"plain"'), 'plain');
    const object = { x: 1 };
    assert.equal(parse(object), object);
    for (const text of ['', '  plain text  ', 'x =>', '(a, b) =>   ', 'a => +', 'x = > 4', 'a\tb']) {
        assert.equal(parse(text), text);
    }
});

test('long whitespace runs handle valid callbacks and plain text', () => {
    const tabs = '\t'.repeat(100000);
    assert.equal(parse('x' + tabs + '=> x')(7), 7);
    assert.equal(parse('(x' + tabs + ')' + tabs + '=> x')(8), 8);
    for (const text of ['x' + tabs + '!', '(x' + tabs + '!', 'a\n'.repeat(50000) + '!', 'function(' + '){'.repeat(50000)]) {
        assert.equal(parse(text), text);
    }
});
