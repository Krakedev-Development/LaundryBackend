import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { retryWithBackoff } from '../../src/common/retry';

const fakeSleep = () => {
  const waits: number[] = [];
  return { waits, sleep: async (ms: number) => void waits.push(ms) };
};

describe('retryWithBackoff', () => {
  it('no reintenta si el primer intento sale bien', async () => {
    const { waits, sleep } = fakeSleep();
    let calls = 0;
    const r = await retryWithBackoff(async () => ++calls, {
      shouldRetry: (o) => 'error' in o,
      sleep,
    });
    assert.equal(r, 1);
    assert.deepEqual(waits, []);
  });
  it('reintenta con espera exponencial y jitter acotado por el tope', async () => {
    const { waits, sleep } = fakeSleep();
    let calls = 0;
    await assert.rejects(
      retryWithBackoff(
        async () => {
          calls++;
          throw new Error('red');
        },
        {
          maxAttempts: 4,
          baseDelayMs: 100,
          maxDelayMs: 250,
          shouldRetry: () => true,
          sleep,
          random: () => 0.5,
        },
      ),
      /red/,
    );
    assert.equal(calls, 4);
    assert.deepEqual(waits, [50, 100, 125]);
  });
  it('no reintenta cuando shouldRetry lo rechaza', async () => {
    const { waits, sleep } = fakeSleep();
    let calls = 0;
    await assert.rejects(
      retryWithBackoff(
        async () => {
          calls++;
          throw new Error('fatal');
        },
        { shouldRetry: () => false, sleep },
      ),
    );
    assert.equal(calls, 1);
    assert.deepEqual(waits, []);
  });
  it('reintenta segun el resultado y devuelve el ultimo al agotar intentos', async () => {
    const { waits, sleep } = fakeSleep();
    let calls = 0;
    const r = await retryWithBackoff(async () => ({ status: 503, n: ++calls }), {
      maxAttempts: 3,
      shouldRetry: (o) => 'result' in o && o.result.status === 503,
      sleep,
      random: () => 1,
      baseDelayMs: 10,
    });
    assert.equal(r.n, 3);
    assert.equal(waits.length, 2);
  });
  it('respeta la espera pedida por el servidor con tope', async () => {
    const { waits, sleep } = fakeSleep();
    let calls = 0;
    await retryWithBackoff(async () => ++calls, {
      maxAttempts: 3,
      maxDelayMs: 1000,
      shouldRetry: (o) => 'result' in o && o.result < 3,
      retryAfterMs: (o) => ('result' in o && o.result === 1 ? 400 : 99_999),
      sleep,
    });
    assert.deepEqual(waits, [400, 1000]);
  });
  it('se recupera tras un fallo transitorio', async () => {
    const { sleep } = fakeSleep();
    let calls = 0;
    const r = await retryWithBackoff(
      async () => {
        if (++calls < 2) throw new Error('x');
        return 'ok';
      },
      { shouldRetry: () => true, sleep },
    );
    assert.equal(r, 'ok');
  });
});
