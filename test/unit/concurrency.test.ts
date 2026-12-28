import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { mapWithConcurrency } from '../../src/common/concurrency';

describe('mapWithConcurrency', () => {
  it('conserva el orden y respeta el maximo de tareas simultaneas', async () => {
    let active = 0;
    let peak = 0;
    const out = await mapWithConcurrency([5, 1, 4, 2, 3, 0], 3, async (n) => {
      active++;
      peak = Math.max(peak, active);
      await new Promise((r) => setTimeout(r, n));
      active--;
      return n * 10;
    });
    assert.deepEqual(out, [50, 10, 40, 20, 30, 0]);
    assert.ok(peak <= 3);
  });
  it('maneja listas vacias', async () => {
    assert.deepEqual(await mapWithConcurrency([], 3, async () => 1), []);
  });
});
