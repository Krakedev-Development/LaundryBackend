import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { Prisma } from '../../src/generated/prisma/client';
import { withSerializableRetry } from '../../src/common/prisma-retry';

const known = (code: string) =>
  new Prisma.PrismaClientKnownRequestError('fallo', { code, clientVersion: 'test' });

const fakeSleep = () => {
  const waits: number[] = [];
  return { waits, sleep: async (ms: number) => void waits.push(ms) };
};

describe('withSerializableRetry', () => {
  it('reintenta P2034 y devuelve el resultado cuando se recupera', async () => {
    const { waits, sleep } = fakeSleep();
    let calls = 0;
    const r = await withSerializableRetry(
      async () => {
        if (++calls < 3) throw known('P2034');
        return 'ok';
      },
      { sleep, random: () => 0.5 },
    );
    assert.equal(r, 'ok');
    assert.equal(calls, 3);
    assert.deepEqual(waits, [25, 50]);
  });
  it('relanza P2034 tras agotar los 3 intentos', async () => {
    const { sleep } = fakeSleep();
    let calls = 0;
    await assert.rejects(
      withSerializableRetry(
        async () => {
          calls++;
          throw known('P2034');
        },
        { sleep },
      ),
      (e: Prisma.PrismaClientKnownRequestError) => e.code === 'P2034',
    );
    assert.equal(calls, 3);
  });
  it('no reintenta otros códigos de Prisma', async () => {
    const { waits, sleep } = fakeSleep();
    let calls = 0;
    await assert.rejects(
      withSerializableRetry(
        async () => {
          calls++;
          throw known('P2002');
        },
        { sleep },
      ),
    );
    assert.equal(calls, 1);
    assert.deepEqual(waits, []);
  });
  it('no reintenta errores que no son de Prisma', async () => {
    const { sleep } = fakeSleep();
    let calls = 0;
    await assert.rejects(
      withSerializableRetry(
        async () => {
          calls++;
          throw new Error('otro');
        },
        { sleep },
      ),
      /otro/,
    );
    assert.equal(calls, 1);
  });
});
