import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { UnprocessableEntityException } from '@nestjs/common';
import type { AuthUser } from '../../src/common/decorators/auth.decorators';
import { PolicyService } from '../../src/policy/policy.service';

function setup(initial: unknown) {
  let current = initial;
  let reads = 0;
  const tx = {
    businessPolicy: {
      findFirst: async () => null,
      updateMany: async () => ({}),
      create: async () => ({ id: 'new', version: 1 }),
    },
    auditLog: { create: async () => ({}) },
  };
  const prisma = {
    businessPolicy: {
      findFirst: async () => {
        reads++;
        return current;
      },
    },
    $transaction: async (fn: (t: typeof tx) => unknown) => fn(tx),
  };
  const service = new PolicyService(prisma as never);
  let time = 0;
  service.now = () => time;
  return {
    service,
    reads: () => reads,
    advance: (ms: number) => (time += ms),
    set: (v: unknown) => (current = v),
  };
}

describe('PolicyService caché de política activa', () => {
  it('reutiliza la política dentro del TTL de 5 s', async () => {
    const t = setup({ id: 'p1' });
    await t.service.getActive();
    t.advance(4999);
    await t.service.getActive();
    assert.equal(t.reads(), 1);
  });
  it('vuelve a consultar al expirar el TTL', async () => {
    const t = setup({ id: 'p1' });
    await t.service.getActive();
    t.advance(5000);
    t.set({ id: 'p2' });
    assert.equal((await t.service.getActive())?.id, 'p2');
    assert.equal(t.reads(), 2);
  });
  it('no cachea la ausencia de política', async () => {
    const t = setup(null);
    await assert.rejects(t.service.requireActive(), (e) => e instanceof UnprocessableEntityException);
    t.set({ id: 'p1' });
    assert.equal((await t.service.requireActive()).id, 'p1');
    assert.equal(t.reads(), 2);
  });
  it('devuelve copias superficiales para que no se contamine la caché', async () => {
    const t = setup({ id: 'p1', taxRate: 1 });
    const a = (await t.service.getActive()) as unknown as { taxRate: number };
    a.taxRate = 99;
    const b = (await t.service.getActive()) as unknown as { taxRate: number };
    assert.equal(b.taxRate, 1);
  });
  it('publish invalida la caché de inmediato', async () => {
    const t = setup({ id: 'p1' });
    await t.service.getActive();
    t.set({ id: 'p2' });
    await t.service.publish({ id: 'a', role: 'ADMIN' } as AuthUser, {
      timezone: 'UTC',
      reason: 'cambio',
    } as never);
    assert.equal((await t.service.getActive())?.id, 'p2');
    assert.equal(t.reads(), 2);
  });
});
