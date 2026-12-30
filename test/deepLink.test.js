// Unit tests for dashboard links (src/utils/deepLink.js).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseDeepLink, deepLinkQuery, isOperationName } from '../src/utils/deepLink.js';

const COMBOS = ['bf16_32x32', 'fp32_32x32', 'p100a_bf16_32x32'];

test('parseDeepLink keeps known combos in the fixed order and validates the rest', () => {
  assert.deepEqual(parseDeepLink('?combos=p100a_bf16_32x32,bf16_32x32&op=gelu_bw&q=relu', COMBOS), {
    combos: ['bf16_32x32', 'p100a_bf16_32x32'],
    op: 'gelu_bw',
    q: 'relu',
  });
  assert.deepEqual(parseDeepLink('', COMBOS), { combos: null, op: null, q: null });
  assert.deepEqual(parseDeepLink(undefined, COMBOS), { combos: null, op: null, q: null });
  // Unknown combos are dropped; none left means "no opinion".
  assert.deepEqual(parseDeepLink('?combos=nope,fp32_32x32', COMBOS).combos, ['fp32_32x32']);
  assert.equal(parseDeepLink('?combos=nope,__proto__', COMBOS).combos, null);
  // Names are normalised to lower case; anything that is not an identifier is ignored.
  assert.equal(parseDeepLink('?op=ReLU', COMBOS).op, 'relu');
  assert.equal(parseDeepLink('?op=%3Cimg%20src%3Dx%3E', COMBOS).op, null);
  assert.equal(parseDeepLink(`?op=${'a'.repeat(65)}`, COMBOS).op, null);
  assert.equal(parseDeepLink(`?q=${'a'.repeat(200)}`, COMBOS).q.length, 64);
  assert.equal(parseDeepLink('?q=%20%20', COMBOS).q, null);
});

test('isOperationName accepts only short lowercase identifiers', () => {
  for (const ok of ['add', 'gelu_bw', 'logical_and_', 'atan2', 'log1p']) assert.ok(isOperationName(ok), ok);
  for (const bad of ['', 'Add', 'a b', 'a-b', 'a/b', '<b>', 'a'.repeat(65), null, 5]) {
    assert.ok(!isOperationName(bad), String(bad));
  }
});

test('deepLinkQuery round-trips through parseDeepLink', () => {
  const query = deepLinkQuery({ combos: ['bf16_32x32', 'p100a_bf16_32x32'], op: 'add' });
  assert.equal(query, '?combos=bf16_32x32%2Cp100a_bf16_32x32&op=add');
  assert.deepEqual(parseDeepLink(query, COMBOS), {
    combos: ['bf16_32x32', 'p100a_bf16_32x32'],
    op: 'add',
    q: null,
  });
  assert.equal(deepLinkQuery({ combos: [], op: null }), '');
  assert.equal(deepLinkQuery(), '');
  assert.equal(deepLinkQuery({ combos: [null], op: 'add' }), '?op=add');
});
