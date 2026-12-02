import assert from 'node:assert/strict';
import test from 'node:test';
import { acceptBinding } from '../src/lib/bindSource.ts';

test('acceptBinding: an unbound window takes either source', () => {
  for (const source of ['explicit', 'remembered'] as const) assert.equal(acceptBinding({}, { sessionId: 's', source }), true, source);
});

test('acceptBinding: explicit (daemon-opened) always wins', () => {
  assert.equal(acceptBinding({ sessionId: 'a', source: 'remembered' }, { sessionId: 'b', source: 'explicit' }), true);
  assert.equal(acceptBinding({ sessionId: 'a', source: 'explicit' }, { sessionId: 'b', source: 'explicit' }), true);
  assert.equal(acceptBinding({ sessionId: 'a', source: 'remembered' }, { sessionId: 'a', source: 'explicit' }), true, 'same id upgrades the source');
});

test('acceptBinding: a remembered session never replaces a binding', () => {
  assert.equal(acceptBinding({ sessionId: 'opened', source: 'explicit' }, { sessionId: 'old', source: 'remembered' }), false);
  assert.equal(acceptBinding({ sessionId: 'x', source: 'explicit' }, { sessionId: 'x', source: 'remembered' }), false, 'same id never lowers the source');
});
