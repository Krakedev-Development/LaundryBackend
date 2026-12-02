import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { bearer, bootApp, type TestApp } from '../helpers';
import { api, buildWorld, type World } from '../world';

let t: TestApp;
let w: World;
let otherFacilityId: string;

const get = (token: string, path: string) => t.http.get(`${api}${path}`).set(bearer(token));
const post = (token: string, path: string, body: object = {}) =>
  t.http.post(`${api}${path}`).set(bearer(token)).send(body);

before(async () => {
  t = await bootApp();
  w = await buildWorld(t);
  const fac = await t.prisma.facility.findUniqueOrThrow({ where: { id: w.facilityId } });
  otherFacilityId = (
    await t.prisma.facility.create({
      data: { zoneId: fac.zoneId, name: 'Otra sede', address: 'Av 2', latitude: 5, longitude: 5 },
    })
  ).id;

  const c = await w.newClient('rep1@test.local');
  await w.credit(c.customerId, 200);
  // Pagado y entregado: recogida con franja (a tiempo) y entrega sin franja.
  const paid = await w.order(c);
  await post(c.token, `/orders/${paid}/pay`, { expectedVersion: 1 }).expect(201);
  await t.prisma.order.update({ where: { id: paid }, data: { status: 'DELIVERED' } });
  await t.prisma.fulfillmentLeg.updateMany({
    where: { orderId: paid },
    data: { status: 'COMPLETED', completedAt: new Date() },
  });
  // Cancelado: no suma ingresos.
  const cancelled = await w.order(c);
  await post(c.token, `/orders/${cancelled}/cancel`, {
    expectedVersion: await w.version(cancelled), reason: 'Ya no lo necesito',
  }).expect(201);
  // De otra sede: el supervisor no lo ve.
  const elsewhere = await w.order(c);
  await t.prisma.order.update({ where: { id: elsewhere }, data: { facilityId: otherFacilityId } });
  await post(w.admin, '/incidents', {
    orderId: paid, type: 'DAMAGE', severity: 'HIGH', description: 'Prenda con mancha',
  }).expect(201);
});
after(() => t.close());

describe('reportes', () => {
  it('el administrador ve todas las sedes con datos del servidor', async () => {
    const res = await get(w.admin, '/reports/summary').expect(200);
    const r = res.body;
    assert.equal(r.facilityId, null);
    assert.equal(r.orders.total, 3);
    assert.equal(r.orders.cancelled, 1);
    assert.equal(r.orders.delivered, 1);
    assert.equal(r.orders.daily.length, 30);
    assert.equal(r.orders.daily.at(-1).created, 3);
    assert.equal(r.revenue.paidOrders, 1);
    assert.ok(r.revenue.collected > 0);
    assert.deepEqual(r.punctuality.pickup, { completed: 1, onTime: 1, late: 0, withoutSlot: 0 });
    assert.equal(r.punctuality.delivery.completed, 1);
    assert.equal(r.incidents.total, 1);
    assert.equal(r.customers.active, 1);
    assert.equal(r.customers.firstTime, 1);
    assert.deepEqual(
      r.byFacility.map((f: { name: string; orders: number }) => [f.name, f.orders]),
      [['Otra sede', 1], ['Sede', 2]],
    );
  });

  it('el supervisor solo ve su sede y no puede pedir otra', async () => {
    const res = await get(w.supervisor, '/reports/summary').expect(200);
    assert.equal(res.body.facilityId, w.facilityId);
    assert.equal(res.body.orders.total, 2);
    assert.deepEqual(res.body.byFacility, []);
    await get(w.supervisor, `/reports/summary?facilityId=${otherFacilityId}`).expect(403);
    const rows = await get(w.supervisor, '/reports/orders').expect(200);
    assert.equal(rows.body.rows.length, 2);
    assert.ok(rows.body.rows.every((o: { facilityName: string }) => o.facilityName === 'Sede'));
  });

  it('filtra por sede y por fechas, y valida el rango', async () => {
    const one = await get(w.admin, `/reports/summary?facilityId=${otherFacilityId}`).expect(200);
    assert.equal(one.body.orders.total, 1);
    const past = await get(w.admin, '/reports/summary?from=2020-01-01&to=2020-01-31').expect(200);
    assert.equal(past.body.orders.total, 0);
    assert.equal(past.body.orders.daily.length, 31);
    await get(w.admin, '/reports/summary?from=2020-02-01&to=2020-01-01').expect(400);
    await get(w.admin, '/reports/summary?from=2019-01-01&to=2020-06-01').expect(400);
    await get(w.admin, '/reports/summary?from=ayer').expect(400);
  });

  it('exporta una fila por solicitud con cliente, sede y entrega', async () => {
    const res = await get(w.admin, '/reports/orders').expect(200);
    assert.equal(res.body.truncated, false);
    assert.equal(res.body.rows.length, 3);
    const delivered = res.body.rows.find((o: { status: string }) => o.status === 'DELIVERED');
    assert.equal(delivered.customerName, 'Cliente Prueba');
    assert.ok(delivered.deliveredAt);
  });

  it('un cliente o un chofer no acceden a los reportes', async () => {
    const c = await w.newClient('rep2@test.local');
    await get(c.token, '/reports/summary').expect(403);
    await get(w.driverToken, '/reports/orders').expect(403);
  });
});
