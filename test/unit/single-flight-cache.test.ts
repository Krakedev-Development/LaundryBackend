import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { SingleFlightCache } from '../../src/tracking/single-flight-cache';

describe('SingleFlightCache', () => {
  it('comparte una sola construccion entre llamadas simultaneas', async () => {
    let calls = 0;
    const cache = new SingleFlightCache<number>(3_000, () => 0);
    const build = async () => {
      calls++;
      await new Promise((r) => setTimeout(r, 5));
      return 42;
    };
    const results = await Promise.all([cache.get(build), cache.get(build), cache.get(build)]);
    assert.deepEqual(results, [42, 42, 42]);
    assert.equal(calls, 1);
  });

  it('reutiliza el resultado dentro del TTL y reconstruye al vencer', async () => {
    let clock = 0;
    let calls = 0;
    const cache = new SingleFlightCache<number>(3_000, () => clock);
    const build = async () => ++calls;
    assert.equal(await cache.get(build), 1);
    clock = 2_999;
    assert.equal(await cache.get(build), 1);
    clock = 3_000;
    assert.equal(await cache.get(build), 2);
  });

  it('no guarda errores y permite reintentar', async () => {
    const cache = new SingleFlightCache<number>(3_000, () => 0);
    await assert.rejects(cache.get(async () => Promise.reject(new Error('falla'))));
    assert.equal(await cache.get(async () => 7), 7);
  });

  it('invalidate descarta el valor y el resultado de una construccion en curso', async () => {
    let calls = 0;
    const cache = new SingleFlightCache<number>(3_000, () => 0);
    let release: () => void = () => undefined;
    const slow = cache.get(async () => {
      calls++;
      await new Promise<void>((r) => (release = r));
      return 1;
    });
    cache.invalidate();
    release();
    assert.equal(await slow, 1);
    assert.equal(await cache.get(async () => ++calls), 2);
    assert.equal(await cache.get(async () => ++calls), 2);
  });
});
