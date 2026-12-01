import assert from 'node:assert/strict';
import { test } from 'node:test';
import { miniDayChartXs } from '../src/features/watchlist/mini-day-chart-layout.ts';

test('a full Globex session has no prices stacked on the right edge', () => {
  const xs = miniDayChartXs(276, 64, true, true);
  assert.equal(xs[0], 0);
  assert.equal(xs.at(-1), 64);
  assert.ok(xs.every((x, i) => i === 0 || x > xs[i - 1]));
});

test('six overnight hours occupy about a quarter of the futures session', () => {
  const xs = miniDayChartXs(72, 100, true, true);
  assert.ok(xs.at(-1) > 25 && xs.at(-1) < 27);
});

test('an equity session still spans the chart and partial sessions leave space', () => {
  assert.equal(miniDayChartXs(78, 64, true, false).at(-1), 64);
  assert.ok(miniDayChartXs(39, 64, true, false).at(-1) < 32);
});

test('daily fallback spans its own history, independent of the session clock', () => {
  for (const futures of [false, true]) {
    assert.deepEqual(miniDayChartXs(3, 64, false, futures), [0, 32, 64]);
  }
});

test('empty, first-bar, and oversized series stay finite and in bounds', () => {
  assert.deepEqual(miniDayChartXs(0, 64, true, true), []);
  assert.deepEqual(miniDayChartXs(1, 64, true, true), [0]);
  const xs = miniDayChartXs(280, 64, true, true);
  assert.equal(xs.at(-1), 64);
  assert.ok(xs.every((x, i) => Number.isFinite(x) && (i === 0 || x > xs[i - 1])));
});
