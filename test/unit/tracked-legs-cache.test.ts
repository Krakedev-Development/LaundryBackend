import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { TrackedLegsCache } from '../../src/tracking/tracked-legs-cache';

const leg = (orderId: string) => ({ orderId });

describe('TrackedLegsCache', () => {
  it('guarda y expira por TTL', () => {
    let clock = 0;
    const cache = new TrackedLegsCache<{ orderId: string }>(10_000, () => clock);
    cache.set('d1', [leg('o1')], cache.currentGeneration());
    assert.deepEqual(cache.get('d1'), [leg('o1')]);
    clock = 10_000;
    assert.equal(cache.get('d1'), null);
  });

  it('la invalidacion dirigida solo afecta a los choferes del pedido', () => {
    const cache = new TrackedLegsCache<{ orderId: string }>(10_000, () => 0);
    const g = cache.currentGeneration();
    cache.set('d1', [leg('o1')], g);
    cache.set('d2', [leg('o2')], g);
    cache.set('d3', [], g);
    cache.invalidateFor('o1', ['d3']);
    assert.equal(cache.get('d1'), null);
    assert.equal(cache.get('d3'), null);
    assert.deepEqual(cache.get('d2'), [leg('o2')]);
  });

  it('una consulta iniciada antes de invalidar no guarda su resultado', () => {
    const cache = new TrackedLegsCache<{ orderId: string }>(10_000, () => 0);
    const stale = cache.currentGeneration();
    cache.invalidateFor('o1', []);
    cache.set('d1', [leg('o1')], stale);
    assert.equal(cache.get('d1'), null);
    cache.set('d1', [leg('o1')], cache.currentGeneration());
    assert.notEqual(cache.get('d1'), null);
  });

  it('invalidateAll vacia todo', () => {
    const cache = new TrackedLegsCache<{ orderId: string }>(10_000, () => 0);
    cache.set('d1', [], cache.currentGeneration());
    cache.invalidateAll();
    assert.equal(cache.get('d1'), null);
  });
});
