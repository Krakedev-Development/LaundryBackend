import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { bearer, bootApp, type TestApp } from '../helpers';
import { api, buildWorld, FULL_POLICY, type Client, type World } from '../world';

let t: TestApp;
let w: World;

const post = (token: string, path: string, body: object = {}) =>
  t.http.post(`${api}${path}`).set(bearer(token)).send(body);
const get = (token: string, path: string) =>
  t.http.get(`${api}${path}`).set(bearer(token));
const publish = (over: Record<string, unknown> = {}) =>
  post(w.admin, '/policy', { ...FULL_POLICY, ...over }).expect(201);
// Resuelve la versión vigente justo al ejecutar la petición.
const move = (token: string, id: string, to: string) => ({
  async expect(status: number) {
    const expectedVersion = await w.version(id);
    return post(token, `/orders/${id}/transitions`, { to, expectedVersion }).expect(status);
  },
});

// Pedido pagado y con el chofer asignado a la recogida.
async function assigned(c: Client) {
  await w.credit(c.customerId, 100);
  const id = await w.order(c);
  await post(c.token, `/orders/${id}/pay`, { expectedVersion: 1 }).expect(201);
  await post(w.admin, `/orders/${id}/assign`, {
    expectedVersion: await w.version(id), leg: 'INBOUND', driverId: w.driverId,
  }).expect(201);
  return id;
}

before(async () => {
  t = await bootApp();
  w = await buildWorld(t);
});
after(() => t.close());

describe('puntos y canjes', () => {
  it('suma al completar según la política del pedido y no duplica', async () => {
    await publish({ pointsPerCurrencyUnit: 2 });
    const c = await w.newClient('points@test.local');
    await w.credit(c.customerId, 100);
    const id = await w.order(c); // total 15.4
    await post(c.token, `/orders/${id}/pay`, { expectedVersion: 1 }).expect(201);
    await t.prisma.order.update({ where: { id }, data: { status: 'DELIVERED' } });
    await post(w.admin, `/orders/${id}/complete`, { expectedVersion: await w.version(id) }).expect(201);
    assert.equal((await get(c.token, '/points')).body.balance, 30); // floor(15.4 * 2)
    await post(w.admin, `/orders/${id}/complete`, { expectedVersion: await w.version(id) }).expect(409);
    assert.equal((await get(c.token, '/points')).body.balance, 30);

    // Una política posterior no altera pedidos ya creados.
    await publish({ pointsPerCurrencyUnit: 100 });
    assert.equal((await get(c.token, '/points')).body.balance, 30);
    await publish();
  });

  it('configura los dólares, valida la base y conserva ambos valores en la versión del pedido', async () => {
    for (const invalid of [0, -1, null, 0.001]) await post(w.admin, '/policy', { ...FULL_POLICY, pointsPerCurrencyUnit: 10, pointsCurrencyAmount: invalid }).expect(400);
    const configured = await publish({ pointsPerCurrencyUnit: 10, pointsCurrencyAmount: 5 });
    assert.equal(Number(configured.body.pointsCurrencyAmount), 5);
    const c = await w.newClient('points.amount@test.local');
    assert.equal(Number((await get(c.token, '/policy')).body.pointsCurrencyAmount), 5);
    await w.credit(c.customerId, 100);
    const id = await w.order(c);
    const order = await t.prisma.order.findUniqueOrThrow({ where: { id } });
    await post(c.token, `/orders/${id}/pay`, { expectedVersion: 1 }).expect(201);
    await publish({ pointsPerCurrencyUnit: 100, pointsCurrencyAmount: 2 });
    await t.prisma.order.update({ where: { id }, data: { status: 'DELIVERED' } });
    await post(w.admin, `/orders/${id}/complete`, { expectedVersion: await w.version(id) }).expect(201);
    assert.equal((await get(c.token, '/points')).body.balance, order.total.mul(10).div(5).floor().toNumber());
    await publish();
  });

  it('sin tasa configurada no se acumulan puntos', async () => {
    const c = await w.newClient('nopoints@test.local');
    await w.credit(c.customerId, 100);
    const id = await w.order(c);
    await post(c.token, `/orders/${id}/pay`, { expectedVersion: 1 }).expect(201);
    await t.prisma.order.update({ where: { id }, data: { status: 'DELIVERED' } });
    await post(w.admin, `/orders/${id}/complete`, { expectedVersion: await w.version(id) }).expect(201);
    assert.equal((await get(c.token, '/points')).body.balance, 0);
  });

  it('canjear reserva puntos; el rechazo los devuelve y la aprobación los consume', async () => {
    const c = await w.newClient('redeem@test.local');
    // Con un pedido en la sede el cliente queda al alcance del supervisor que revisa el canje.
    await w.order(c);
    await t.prisma.pointsLedgerEntry.create({
      data: { customerId: c.customerId, points: 30, reason: 'FIXTURE' },
    });
    const reward = await post(w.admin, '/catalog/rewards', { title: 'Descuento', pointsCost: 20 }).expect(201);
    await post(c.token, '/points/redeem', { rewardId: '00000000-0000-4000-8000-000000000000' }).expect(404);
    const r1 = await post(c.token, '/points/redeem', { rewardId: reward.body.id }).expect(201);
    assert.equal((await get(c.token, '/points')).body.balance, 10);
    await post(c.token, '/points/redeem', { rewardId: reward.body.id }).expect(409); // sin puntos

    await post(c.token, `/redemptions/${r1.body.id}/review`, { approve: true }).expect(403);
    await post(w.supervisor, `/redemptions/${r1.body.id}/review`, { approve: false }).expect(400);
    await post(w.supervisor, `/redemptions/${r1.body.id}/review`, { approve: false, reason: 'Sin stock' }).expect(201);
    assert.equal((await get(c.token, '/points')).body.balance, 30);
    await post(w.supervisor, `/redemptions/${r1.body.id}/review`, { approve: true }).expect(409);

    const r2 = await post(c.token, '/points/redeem', { rewardId: reward.body.id }).expect(201);
    await post(w.supervisor, `/redemptions/${r2.body.id}/review`, { approve: true }).expect(201);
    assert.equal((await get(c.token, '/points')).body.balance, 10);
    const mine = await get(c.token, '/redemptions?status=APPROVED').expect(200);
    assert.equal(mine.body.length, 1);
  });

  it('dos canjes simultáneos no gastan puntos que no hay', async () => {
    const c = await w.newClient('redeemrace@test.local');
    await t.prisma.pointsLedgerEntry.create({
      data: { customerId: c.customerId, points: 25, reason: 'FIXTURE' },
    });
    const reward = await post(w.admin, '/catalog/rewards', { title: 'Otro', pointsCost: 20 }).expect(201);
    const rs = await Promise.all([
      post(c.token, '/points/redeem', { rewardId: reward.body.id }),
      post(c.token, '/points/redeem', { rewardId: reward.body.id }),
    ]);
    assert.deepEqual(rs.map((r) => r.status).sort(), [201, 409]);
    assert.equal((await get(c.token, '/points')).body.balance, 5);
  });
});

describe('incidencias', () => {
  it('el chofer retiene el pedido, el flujo se pausa y se reanuda al resolver', async () => {
    const c = await w.newClient('inc@test.local');
    const id = await assigned(c);
    await move(w.driverToken, id, 'HEADING_TO_PICKUP').expect(201);

    // El cliente puede reportar, pero no retener.
    await post(c.token, '/incidents', {
      orderId: id, type: 'CUSTOMER_REPORT', severity: 'LOW', description: 'Cambio de dirección', holdOrder: true,
    }).expect(403);
    await post(c.token, '/incidents', {
      orderId: id, type: 'CUSTOMER_REPORT', severity: 'LOW', description: 'Cambio de dirección',
    }).expect(201);
    assert.equal((await t.prisma.order.findUniqueOrThrow({ where: { id } })).status, 'HEADING_TO_PICKUP');

    const inc = await post(w.driverToken, '/incidents', {
      orderId: id, type: 'CUSTOMER_ABSENT', severity: 'MEDIUM', description: 'No responde', holdOrder: true,
    }).expect(201);
    assert.equal(inc.body.previousStatus, 'HEADING_TO_PICKUP');
    assert.equal((await t.prisma.order.findUniqueOrThrow({ where: { id } })).status, 'INCIDENT');
    // Retenido: no avanza ni se cancela por el flujo normal.
    await move(w.driverToken, id, 'ARRIVED_FOR_PICKUP').expect(409);
    await post(w.admin, `/orders/${id}/cancel`, { expectedVersion: await w.version(id), reason: 'x' }).expect(409);

    await post(w.supervisor, `/incidents/${inc.body.id}/status`, { status: 'CLOSED' }).expect(409);
    await post(w.supervisor, `/incidents/${inc.body.id}/status`, { status: 'IN_REVIEW' }).expect(201);
    await post(w.supervisor, `/incidents/${inc.body.id}/status`, { status: 'RESOLVED' }).expect(400);
    await post(c.token, `/incidents/${inc.body.id}/status`, { status: 'RESOLVED', resolution: 'x' }).expect(403);
    const resolved = await post(w.supervisor, `/incidents/${inc.body.id}/status`, {
      status: 'RESOLVED', resolution: 'Cliente contactado',
    }).expect(201);
    assert.equal(resolved.body.status, 'RESOLVED');
    assert.equal((await t.prisma.order.findUniqueOrThrow({ where: { id } })).status, 'HEADING_TO_PICKUP');
    await move(w.driverToken, id, 'ARRIVED_FOR_PICKUP').expect(201);
    await post(w.supervisor, `/incidents/${inc.body.id}/status`, { status: 'CLOSED' }).expect(201);

    // Visibilidad: el cliente solo ve lo que reportó; el personal ve todo.
    assert.equal((await get(c.token, '/incidents')).body.length, 1);
    assert.equal((await get(w.supervisor, `/incidents?orderId=${id}`)).body.length, 2);
  });

  it('no se retiene un pedido sin pagar ni se retiene dos veces', async () => {
    const c = await w.newClient('inc2@test.local');
    const unpaid = await w.order(c);
    await post(w.supervisor, '/incidents', {
      orderId: unpaid, type: 'X', severity: 'LOW', description: 'd', holdOrder: true,
    }).expect(409);
    const id = await assigned(c);
    const body = { orderId: id, type: 'X', severity: 'HIGH', description: 'd', holdOrder: true };
    await post(w.supervisor, '/incidents', body).expect(201);
    await post(w.supervisor, '/incidents', body).expect(409);
  });
});

describe('chat y notificaciones', () => {
  it('solo participantes escriben y leen; el cliente recibe aviso del personal', async () => {
    const c = await w.newClient('chat@test.local');
    const other = await w.newClient('chat-other@test.local');
    const id = await assigned(c);

    await post(other.token, `/orders/${id}/messages`, { text: 'hola' }).expect(404);
    await get(other.token, `/orders/${id}/messages`).expect(404);

    const first = await post(c.token, `/orders/${id}/messages`, { text: 'Toco el timbre' }).expect(201);
    await post(w.driverToken, `/orders/${id}/messages`, { text: 'Voy en camino' }).expect(201);
    await post(w.supervisor, `/orders/${id}/messages`, { text: '   ' }).expect(400);

    const all = await get(c.token, `/orders/${id}/messages`).expect(200);
    assert.deepEqual(all.body.map((m: { text: string }) => m.text), ['Toco el timbre', 'Voy en camino']);
    const after = await get(c.token, `/orders/${id}/messages?after=${encodeURIComponent(first.body.createdAt)}`).expect(200);
    assert.equal(after.body.length, 1);

    const notes = (await get(c.token, '/notifications')).body.data;
    assert.ok(notes.some((n: { category: string }) => n.category === 'CHAT'));

    // Cancelado: el hilo se cierra.
    await post(c.token, `/orders/${id}/cancel`, { expectedVersion: await w.version(id), reason: 'x' }).expect(201);
    await post(c.token, `/orders/${id}/messages`, { text: 'otra vez' }).expect(409);
  });

  it('las notificaciones se leen una a una o todas, y son privadas', async () => {
    const c = await w.newClient('notif@test.local');
    const other = await w.newClient('notif-other@test.local');
    await w.credit(c.customerId, 100);
    const id = await w.order(c);
    await post(c.token, `/orders/${id}/pay`, { expectedVersion: 1 }).expect(201);
    await post(w.admin, `/orders/${id}/assign`, {
      expectedVersion: await w.version(id), leg: 'INBOUND', driverId: w.driverId,
    }).expect(201);

    const list = (await get(c.token, '/notifications')).body;
    assert.ok(list.unread >= 2);
    const titles = list.data.map((n: { title: string }) => n.title);
    assert.ok(titles.includes('Pedido confirmado'));
    assert.ok(titles.includes('Chofer asignado'));

    await post(other.token, `/notifications/${list.data[0].id}/read`).expect(404);
    await post(c.token, `/notifications/${list.data[0].id}/read`).expect(201);
    assert.equal((await get(c.token, '/notifications')).body.unread, list.unread - 1);
    await post(c.token, '/notifications/read-all').expect(201);
    assert.equal((await get(c.token, '/notifications?unread=true')).body.total, 0);
  });
});
