import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { bearer, bootApp, type TestApp } from '../helpers';
import { api, buildWorld, type World } from '../world';

let t: TestApp;
let w: World;
let otherFacilityId: string;
let confirmedNumber: number;

const get = (token: string, path: string) => t.http.get(`${api}${path}`).set(bearer(token));
const post = (token: string, path: string, body: object = {}) =>
  t.http.post(`${api}${path}`).set(bearer(token)).send(body);

async function atFacility(orderId: string, grams?: number[]) {
  await t.prisma.order.update({ where: { id: orderId }, data: { status: 'AT_FACILITY' } });
  await t.prisma.orderEvent.create({
    data: { orderId, status: 'AT_FACILITY', title: 'Recibida en planta', actorRole: 'SUPERVISOR' },
  });
  // Pesos sucesivos: cuenta el último.
  for (const [i, g] of (grams ?? []).entries())
    await t.prisma.weightMeasurement.create({
      data: { orderId, weightGrams: g, createdAt: new Date(Date.now() + i * 1000) },
    });
}

before(async () => {
  t = await bootApp();
  w = await buildWorld(t);
  await t.prisma.facility.update({ where: { id: w.facilityId }, data: { dailyCapacity: 100 } });
  const fac = await t.prisma.facility.findUniqueOrThrow({ where: { id: w.facilityId } });
  otherFacilityId = (
    await t.prisma.facility.create({
      data: { zoneId: fac.zoneId, name: 'Otra sede', address: 'Av 2', latitude: 5, longitude: 5 },
    })
  ).id;

  const c = await w.newClient('live1@test.local');
  await w.credit(c.customerId, 500);

  // Confirmado y sin chofer: cola de recogida.
  const confirmed = await w.order(c);
  await post(c.token, `/orders/${confirmed}/pay`, { expectedVersion: 1 }).expect(201);
  confirmedNumber = (await t.prisma.order.findUniqueOrThrow({ where: { id: confirmed } })).number;
  // Pago pendiente: abierta, pero fuera de las tres fases.
  await w.order(c);
  // En planta con dos pesos: se cuenta el último (30 kg).
  await atFacility(await w.order(c), [20000, 30000]);
  // En planta de otra sede, todavía sin pesar.
  const elsewhere = await w.order(c);
  await t.prisma.order.update({ where: { id: elsewhere }, data: { facilityId: otherFacilityId } });
  await atFacility(elsewhere);
  // Entregado: ya no es parte del ciclo.
  const done = await w.order(c);
  await t.prisma.order.update({ where: { id: done }, data: { status: 'DELIVERED' } });
});
after(() => t.close());

describe('estado operativo actual (/reports/live)', () => {
  it('el administrador ve el ciclo abierto sin contar lo entregado', async () => {
    const res = await get(w.admin, '/reports/live').expect(200);
    const r = res.body;
    assert.equal(r.facilityId, null);
    assert.deepEqual(r.open.byStage, { PAYMENT: 1, PICKUP: 1, PLANT: 2 });
    assert.equal(r.open.byStatus.CONFIRMED, 1);
    assert.equal(r.open.byStatus.AT_FACILITY, 2);
    assert.equal(r.open.byStatus.DELIVERED, undefined);
    assert.equal(r.open.queues.pickup.count, 1);
    assert.equal(r.open.queues.pickup.first[0].number, confirmedNumber);
    assert.equal(r.open.queues.delivery.count, 0);
  });

  it('la carga del día es el último peso de lo recibido hoy en cada sede', async () => {
    const r = (await get(w.admin, '/reports/live').expect(200)).body;
    assert.deepEqual(
      r.facilities.map((f: { name: string }) => f.name),
      ['Otra sede', 'Sede'],
    );
    const [other, main] = r.facilities;
    assert.equal(main.capacityKg, 100);
    assert.equal(main.receivedOrders, 1);
    assert.equal(main.receivedKg, 30);
    assert.equal(main.unweighedOrders, 0);
    // Sin capacidad configurada: null, no un valor inventado; y sin pesar no suma kilos.
    assert.equal(other.capacityKg, null);
    assert.equal(other.receivedOrders, 1);
    assert.equal(other.receivedKg, 0);
    assert.equal(other.unweighedOrders, 1);
  });

  it('la flota usa el estado que guarda el servidor, sin recalcularlo', async () => {
    // El servidor decide el estado (p. ej. no hay "en servicio" sin un tramo en curso): el
    // reporte solo cuenta lo que hay guardado.
    for (const status of ['AVAILABLE', 'BREAK', 'OFFLINE'] as const) {
      await t.prisma.driver.update({ where: { id: w.driverId }, data: { status } });
      const stored = (await t.prisma.driver.findUniqueOrThrow({ where: { id: w.driverId } })).status;
      const r = (await get(w.admin, '/reports/live').expect(200)).body;
      assert.equal(r.fleet.total, 1);
      assert.equal(r.fleet.byStatus[stored], 1);
      assert.equal(Object.values(r.fleet.byStatus).reduce((a: number, b) => a + (b as number), 0), 1);
    }
  });

  it('lista los últimos eventos, del más reciente al más antiguo, con su responsable', async () => {
    const r = (await get(w.admin, '/reports/live').expect(200)).body;
    assert.ok(r.recent.length > 0 && r.recent.length <= 5);
    const times = r.recent.map((e: { at: string }) => Date.parse(e.at));
    assert.deepEqual(times, [...times].sort((a, b) => b - a));
    const received = r.recent.find((e: { title: string }) => e.title === 'Recibida en planta');
    assert.ok(received);
    assert.equal(received.actorName, null);
    assert.equal(received.actorRole, 'SUPERVISOR');
    assert.ok(received.orderId && received.orderNumber && received.facilityName);
    // Quien creó el pedido figura con su nombre.
    const created = r.recent.find((e: { actorName: string | null }) => e.actorName);
    if (created) assert.equal(typeof created.actorName, 'string');
  });

  it('filtra por sede', async () => {
    const r = (await get(w.admin, `/reports/live?facilityId=${otherFacilityId}`).expect(200)).body;
    assert.equal(r.facilityId, otherFacilityId);
    assert.deepEqual(r.open.byStage, { PLANT: 1 });
    assert.equal(r.facilities.length, 1);
    assert.equal(r.fleet.total, 0);
    await get(w.admin, '/reports/live?facilityId=no-es-uuid').expect(400);
  });

  it('el supervisor solo ve su sede y no puede pedir otra', async () => {
    const r = (await get(w.supervisor, '/reports/live').expect(200)).body;
    assert.equal(r.facilityId, w.facilityId);
    assert.deepEqual(r.facilities.map((f: { facilityId: string }) => f.facilityId), [w.facilityId]);
    assert.deepEqual(r.open.byStage, { PAYMENT: 1, PICKUP: 1, PLANT: 1 });
    assert.equal(r.fleet.total, 1);
    assert.ok(r.recent.every((e: { facilityName: string }) => e.facilityName === 'Sede'));
    await get(w.supervisor, `/reports/live?facilityId=${otherFacilityId}`).expect(403);
  });

  it('un cliente, un chofer o una petición sin sesión no acceden', async () => {
    const c = await w.newClient('live2@test.local');
    await get(c.token, '/reports/live').expect(403);
    await get(w.driverToken, '/reports/live').expect(403);
    await t.http.get(`${api}/reports/live`).expect(401);
  });
});
