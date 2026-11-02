import { test } from 'node:test';
import assert from 'node:assert/strict';
import { localIso, parseBound, tzOffsetMinutes } from '../src/time.ts';

test('Montevideo is UTC-3', () => {
  assert.equal(tzOffsetMinutes(new Date('2026-11-02T01:37:24Z')), -180);
  assert.equal(localIso(new Date('2026-11-02T01:37:24.900Z')), '2026-11-01T22:37:24-03:00');
});

test('a bare date is that day in Montevideo; as an end bound it is the next midnight', () => {
  assert.equal(parseBound('2026-11-01', false).toISOString(), '2026-11-01T03:00:00.000Z');
  assert.equal(parseBound('2026-11-01', true).toISOString(), '2026-11-02T03:00:00.000Z');
  assert.equal(parseBound('2026-11-01T22:00:00-03:00', true).toISOString(), '2026-11-02T01:00:00.000Z');
  assert.throws(() => parseBound('yesterday', false), /isn't a date/);
});
