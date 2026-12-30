import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  DataRetentionService,
  RETENTION_BATCH_SIZE,
  RETENTION_MAX_BATCHES,
} from '../../src/maintenance/data-retention.service';

function delegate(total: number, opts: { fail?: boolean } = {}) {
  const state = { remaining: total, finds: 0, deletes: [] as number[], wheres: [] as object[] };
  return {
    state,
    api: {
      findMany: async ({ where, take }: { where: object; take: number }) => {
        if (opts.fail) throw new Error('boom');
        state.finds++;
        state.wheres.push(where);
        return Array.from({ length: Math.min(take, state.remaining) }, (_, i) => ({ id: 'id' + i }));
      },
      deleteMany: async ({ where }: { where: { id: { in: string[] } } }) => {
        const count = where.id.in.length;
        state.remaining -= count;
        state.deletes.push(count);
        return { count };
      },
    },
  };
}

function build(sizes: Partial<Record<string, number>>, fail: string[] = []) {
  const d = {
    driverLocationPoint: delegate(sizes.driverLocationPoint ?? 0, { fail: fail.includes('driverLocationPoint') }),
    idempotencyKey: delegate(sizes.idempotencyKey ?? 0),
    refreshToken: delegate(sizes.refreshToken ?? 0),
    passwordResetCode: delegate(sizes.passwordResetCode ?? 0),
    notification: delegate(sizes.notification ?? 0),
  };
  const prisma = Object.fromEntries(Object.entries(d).map(([k, v]) => [k, v.api]));
  const config = { get: () => undefined };
  return { service: new DataRetentionService(prisma as never, config as never), d };
}

describe('DataRetentionService', () => {
  it('borra en lotes de 1000 hasta vaciar y cuenta las filas', async () => {
    const { service, d } = build({ idempotencyKey: 2500 });
    const r = await service.purge();
    assert.equal(r.idempotencyKey, 2500);
    assert.deepEqual(d.idempotencyKey.state.deletes, [RETENTION_BATCH_SIZE, RETENTION_BATCH_SIZE, 500]);
    assert.equal(d.refreshToken.state.finds, 1);
  });

  it('respeta el tope de lotes por corrida', async () => {
    const { service, d } = build({ driverLocationPoint: RETENTION_BATCH_SIZE * (RETENTION_MAX_BATCHES + 5) });
    const r = await service.purge();
    assert.equal(r.driverLocationPoint, RETENTION_BATCH_SIZE * RETENTION_MAX_BATCHES);
    assert.equal(d.driverLocationPoint.state.deletes.length, RETENTION_MAX_BATCHES);
  });

  it('un fallo en una tabla no detiene las demás', async () => {
    const { service } = build({ refreshToken: 3, notification: 2 }, ['driverLocationPoint']);
    const r = await service.purge();
    assert.equal(r.driverLocationPoint, 0);
    assert.equal(r.refreshToken, 3);
    assert.equal(r.notification, 2);
  });

  it('los tokens conservan los revocados recientes', async () => {
    const { service, d } = build({ refreshToken: 1 });
    const now = new Date('2026-01-31T00:00:00Z');
    await service.purge(now);
    const cutoff = new Date('2026-01-24T00:00:00Z');
    assert.deepEqual(d.refreshToken.state.wheres[0], {
      OR: [{ expiresAt: { lt: cutoff } }, { revokedAt: { lt: cutoff } }],
    });
  });

  it('no se reentra mientras hay una corrida en curso', async () => {
    const { service, d } = build({ idempotencyKey: 10 });
    const [a, b] = await Promise.all([service.purge(), service.purge()]);
    assert.equal(a.idempotencyKey + b.idempotencyKey, 10);
    assert.equal(d.idempotencyKey.state.deletes.length, 1);
  });
});
