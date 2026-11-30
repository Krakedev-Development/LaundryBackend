import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { runAfterCommit, withAfterCommit } from '../../src/prisma/after-commit';

// Imita `$transaction` interactivo: ejecuta la función y propaga su resultado o su error.
const fakeTransaction = withAfterCommit(async (fn: unknown) =>
  (fn as (tx: object) => Promise<unknown>)({}),
);

describe('avisos después de confirmar la transacción', () => {
  it('sale recién cuando la transacción confirma', async () => {
    const sent: string[] = [];
    const result = await fakeTransaction(async () => {
      runAfterCommit(() => sent.push('push'));
      assert.deepEqual(sent, [], 'no debe salir antes de confirmar');
      return 'ok';
    });
    assert.equal(result, 'ok');
    assert.deepEqual(sent, ['push']);
  });

  it('no sale si la transacción se revierte', async () => {
    const sent: string[] = [];
    await assert.rejects(
      fakeTransaction(async () => {
        runAfterCommit(() => sent.push('push'));
        throw new Error('conflicto de versión');
      }),
      /conflicto de versión/,
    );
    assert.deepEqual(sent, []);
  });

  it('fuera de una transacción sale en el acto', () => {
    const sent: string[] = [];
    runAfterCommit(() => sent.push('push'));
    assert.deepEqual(sent, ['push']);
  });

  it('un aviso que falla no impide los demás ni revierte la operación', async () => {
    const sent: string[] = [];
    const result = await fakeTransaction(async () => {
      runAfterCommit(() => {
        throw new Error('Expo caído');
      });
      runAfterCommit(() => sent.push('socket'));
      return 'ok';
    });
    assert.equal(result, 'ok');
    assert.deepEqual(sent, ['socket']);
  });

  it('las transacciones de arreglo pasan sin cambios', async () => {
    const batch = withAfterCommit(async (ops: unknown) => (ops as number[]).length);
    assert.equal(await batch([1, 2, 3]), 3);
  });
});
