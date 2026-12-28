import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { NotificationsService } from '../../src/notifications/notifications.service';

function build() {
  const calls = { customerReads: 0, createMany: [] as number[], push: [] as string[][], socket: [] as string[] };
  const db = {
    customer: {
      findMany: async ({ where }: { where: { id: { in: string[] } } }) => {
        calls.customerReads++;
        return where.id.in.map((id) => ({ id, userId: id === 'c-sin-usuario' ? null : 'u-' + id }));
      },
    },
    notification: {
      createManyAndReturn: async ({ data }: { data: Array<Record<string, unknown>> }) => {
        calls.createMany.push(data.length);
        return data.map((d, i) => ({ id: 'n' + calls.createMany.length + '-' + i, readAt: null, createdAt: new Date(), data: null, orderId: null, ...d }));
      },
    },
  };
  const push = { sendToUsers: async (ids: string[]) => void calls.push.push(ids) };
  const gateway = { emitNotification: (userId: string) => void calls.socket.push(userId) };
  const service = new NotificationsService({} as never, {} as never, push as never, gateway as never);
  return { service, db, calls };
}

describe('notifyMany', () => {
  it('lee clientes y crea filas por lotes de 500 y avisa solo a quienes tienen usuario', async () => {
    const { service, db, calls } = build();
    const ids = Array.from({ length: 1001 }, (_, i) => 'c' + i);
    ids.push('c-sin-usuario');
    const rows = await service.notifyMany(db as never, ids, { category: 'PROMO', title: 't', body: 'b' });
    assert.equal(rows.length, 1002);
    assert.equal(calls.customerReads, 3);
    assert.deepEqual(calls.createMany, [500, 500, 2]);
    assert.equal(calls.socket.length, 1001);
    assert.equal(calls.push.length, 1001);
  });
});
