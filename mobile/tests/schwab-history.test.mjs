import assert from 'node:assert/strict';
import test from 'node:test';
import { mapSchwabEquityPoints } from '../src/features/portfolio/schwab-history.ts';

test('daily account values and changes survive the mobile mapping exactly', () => {
  const points = mapSchwabEquityPoints([
    { date: '2026-01-02', equity: 1000 },
    { date: '2026-09-25', equity: 1200 },
  ]);
  assert.deepEqual(points.map(p => p.equity), [1000, 1200]);
  assert.deepEqual(points.map(p => p.profit_loss), [0, 200]);
  assert.equal(points[1].profit_loss_pct, 20);
  assert.deepEqual(points.map(p => new Date(p.timestamp * 1000).toISOString().slice(0, 10)), ['2026-01-02', '2026-09-25']);
});

test('empty and zero-balance accounts do not manufacture chart data', () => {
  assert.deepEqual(mapSchwabEquityPoints([]), []);
  const [point] = mapSchwabEquityPoints([{ date: '2026-09-25', equity: 0 }]);
  assert.equal(point.equity, 0);
  assert.equal(point.profit_loss_pct, 0);
});
