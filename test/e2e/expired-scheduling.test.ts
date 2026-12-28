import { OrderAssignmentExpiryJob } from "../../src/orders/order-assignment-expiry.job";
import assert from 'node:assert/strict';
import { after, before, it } from 'node:test';
import { bearer, bootApp, createUser, login, type TestApp } from '../helpers';
import { api, buildWorld, FULL_POLICY, type World } from '../world';

let t: TestApp;
let w: World;
const post = (token: string, path: string, body: object) => t.http.post(`${api}${path}`).set(bearer(token)).send(body);
const get = (token: string, id: string) => t.http.get(`${api}/orders/${id}`).set(bearer(token));
const replace = async (token: string, id: string, leg: string, slotId: string, expectedVersion?: number) => t.http
  .put(`${api}/orders/${id}/reschedule`).set(bearer(token)).send({ leg, slotId, expectedVersion: expectedVersion ?? await w.version(id) });
const assign = async (id: string) => post(w.admin, `/orders/${id}/assign`, {
  expectedVersion: await w.version(id), leg: 'INBOUND', driverId: w.driverId,
});
const expire = (slotId: string) => t.prisma.timeSlot.update({ where: { id: slotId }, data: { date: new Date('2000-01-01T00:00:00Z') } });
const pay = async (id: string) => post(w.admin, `/orders/${id}/confirm-payment`, { expectedVersion: await w.version(id) }).expect(201);
const publish = (over = {}) => post(w.admin, '/policy', { ...FULL_POLICY, ...over }).expect(201);

before(async () => { t = await bootApp(); w = await buildWorld(t); });
after(() => t.close());

it('conserva el pago, bloquea por entrega vencida y permite a la sede sustituirla liberando cupos', async () => {
  const c = await w.newClient('expired-delivery@test.local');
  const id = await w.order(c);
  const delivery = await w.slot('DRIVER_DELIVERY');
  await t.http.put(`${api}/orders/${id}/outbound`).set(bearer(c.token))
    .send({ expectedVersion: await w.version(id), slotId: delivery }).expect(200);
  await expire(delivery);
  const paid = await pay(id);
  assert.equal(paid.body.scheduling.requiresReschedule, true);
  const current = (await get(c.token, id).expect(200)).body;
  assert.equal(current.paymentStatus, 'PAID');
  assert.deepEqual(current.scheduling.expiredLegs, ['OUTBOUND']);
  assert.equal(current.scheduling.requiresReschedule, true);
  const blocked = await assign(id);
  assert.equal(blocked.status, 422);
  assert.equal(blocked.body.code, 'SCHEDULE_EXPIRED');
  const newSlot = await w.slot('DRIVER_DELIVERY');
  const result = await replace(w.supervisor, id, 'OUTBOUND', newSlot);
  assert.equal(result.status, 200);
  assert.equal(result.body.paymentStatus, 'PAID');
  assert.equal(await t.prisma.notification.count({ where: { orderId: id, title: 'Entrega reprogramada' } }), 1);
  assert.equal((await t.prisma.timeSlot.findUniqueOrThrow({ where: { id: delivery } })).reservedCount, 0);
  assert.equal((await t.prisma.timeSlot.findUniqueOrThrow({ where: { id: newSlot } })).reservedCount, 1);
  assert.equal((await get(c.token, id)).body.scheduling.requiresReschedule, false);
  assert.equal((await assign(id)).status, 201);
});

it('la recogida vencida la sustituye supervisión; el cliente no altera cupos ni versión', async () => {
  const c = await w.newClient('expired-pickup@test.local');
  const id = await w.order(c);
  const inbound = await t.prisma.fulfillmentLeg.findFirstOrThrow({ where: { orderId: id, kind: 'INBOUND' } });
  await expire(inbound.slotId!);
  await pay(id);
  assert.equal((await assign(id)).status, 422);
  const slot = await w.slot('DRIVER_PICKUP', 1);
  const version = await w.version(id);
  assert.equal((await replace(c.token, id, 'INBOUND', slot)).status, 403);
  assert.equal(await w.version(id), version);
  assert.equal((await t.prisma.timeSlot.findUniqueOrThrow({ where: { id: slot } })).reservedCount, 0);
  await t.prisma.timeSlot.update({ where: { id: slot }, data: { reservedCount: 1 } });
  assert.equal((await replace(w.supervisor, id, 'INBOUND', slot)).status, 409);
  await t.prisma.timeSlot.update({ where: { id: slot }, data: { reservedCount: 0 } });
  assert.equal((await replace(w.supervisor, id, 'INBOUND', slot, 999)).status, 409);
  assert.equal((await replace(w.supervisor, id, 'INBOUND', inbound.slotId!)).status, 422);
  await publish({ cutoffMinutes: 100000000 });
  assert.equal((await replace(w.supervisor, id, 'INBOUND', slot)).status, 422);
  await publish();
  assert.equal((await replace(w.supervisor, id, 'INBOUND', slot)).status, 200);
  assert.equal((await assign(id)).status, 201);
  // Aun sin vencer, el corte sigue bloqueando cambios de último momento.
  await publish({ cutoffMinutes: 100000000 });
  assert.equal((await replace(w.supervisor, id, 'INBOUND', await w.slot('DRIVER_PICKUP'))).status, 403);
  await publish();
});

it('revalida al iniciar y permite registrar la llegada de un traslado ya iniciado', async () => {
  const c = await w.newClient('expired-start@test.local');
  const id = await w.order(c);
  await pay(id);
  assert.equal((await assign(id)).status, 201);
  const inbound = await t.prisma.fulfillmentLeg.findFirstOrThrow({ where: { orderId: id, kind: 'INBOUND' } });
  await expire(inbound.slotId!);
  const move = async (to: string) => post(w.driverToken, `/orders/${id}/transitions`, { to, expectedVersion: await w.version(id) });
  assert.equal((await move('HEADING_TO_PICKUP')).status, 422);
  const replaced = await replace(w.supervisor, id, 'INBOUND', await w.slot('DRIVER_PICKUP'));
  assert.equal(replaced.status, 200);
  assert.equal(replaced.body.status, 'CONFIRMED');
  assert.equal(replaced.body.legs.find((l: { kind: string }) => l.kind === 'INBOUND').driverId, null);
  assert.equal((await assign(id)).status, 201);
  assert.equal((await move('HEADING_TO_PICKUP')).status, 201);
  const fresh = await t.prisma.fulfillmentLeg.findUniqueOrThrow({ where: { id: inbound.id } });
  await expire(fresh.slotId!);
  assert.equal((await move('ARRIVED_FOR_PICKUP')).status, 201);
});

it('la configuración desactiva el bloqueo sin borrar el horario ni el pago', async () => {
  const c = await w.newClient('expired-disabled@test.local');
  const id = await w.order(c);
  const inbound = await t.prisma.fulfillmentLeg.findFirstOrThrow({ where: { orderId: id, kind: 'INBOUND' } });
  await expire(inbound.slotId!);
  await pay(id);
  await publish({ requireRescheduleExpiredSlots: false });
  assert.equal((await get(c.token, id)).body.scheduling.requiresReschedule, false);
  assert.equal((await assign(id)).status, 201);
  await publish();
});

it('la sede solo sustituye franjas vencidas de sus pedidos y el chofer no reprograma', async () => {
  const c = await w.newClient('expired-scope@test.local');
  const id = await w.order(c);
  const slot = await w.slot('DRIVER_PICKUP');
  assert.equal((await replace(w.supervisor, id, 'INBOUND', slot)).status, 403);
  const inbound = await t.prisma.fulfillmentLeg.findFirstOrThrow({ where: { orderId: id, kind: 'INBOUND' } });
  await expire(inbound.slotId!);
  await createUser(t, { email: 'expired-other-supervisor@test.local', role: 'SUPERVISOR' });
  const other = await login(t, 'expired-other-supervisor@test.local');
  assert.equal((await replace(other, id, 'INBOUND', slot)).status, 404);
  assert.equal((await replace(w.driverToken, id, 'INBOUND', slot)).status, 403);
});

it('también bloquea el despacho de entrega y su salida por custodia si la franja vence después de asignar', async () => {
  const c = await w.newClient('expired-outbound-dispatch@test.local');
  const id = await w.order(c);
  const slot = await w.slot('DRIVER_DELIVERY');
  await t.http.put(`${api}/orders/${id}/outbound`).set(bearer(c.token))
    .send({ expectedVersion: await w.version(id), slotId: slot }).expect(200);
  await pay(id);
  await t.prisma.order.update({ where: { id }, data: { status: 'READY_FOR_DELIVERY' } });
  await t.prisma.fulfillmentLeg.updateMany({ where: { orderId: id, kind: 'INBOUND' }, data: { status: 'COMPLETED' } });
  await expire(slot);
  const dispatch = async () => post(w.admin, `/orders/${id}/assign`, {
    expectedVersion: await w.version(id), leg: 'OUTBOUND', driverId: w.driverId,
  });
  assert.equal((await dispatch()).status, 422);
  const next = await w.slot('DRIVER_DELIVERY');
  assert.equal((await replace(w.supervisor, id, 'OUTBOUND', next)).status, 200);
  assert.equal((await dispatch()).status, 201);
  const code = (await post(w.driverToken, `/orders/${id}/handoffs/issue`, { type: 'FACILITY_TO_DRIVER' }).expect(201)).body.code;
  await expire(next);
  const blocked = await post(w.admin, `/orders/${id}/handoffs/verify`, {
    type: 'FACILITY_TO_DRIVER', code, expectedVersion: await w.version(id),
  });
  assert.equal(blocked.status, 422);
  assert.equal((await t.prisma.order.findUniqueOrThrow({ where: { id } })).status, 'DELIVERY_ASSIGNED');
  assert.equal(await t.prisma.handoff.count({ where: { orderId: id, status: 'USED' } }), 0);
});

it('el retiro en sede exige sustituir su franja vencida antes de verificar la entrega', async () => {
  const c = await w.newClient('expired-store@test.local');
  const id = await w.order(c, { mode: 'HOME_STORE' });
  const slot = await w.slot('FACILITY_PICKUP');
  await t.http.put(`${api}/orders/${id}/outbound`).set(bearer(c.token))
    .send({ expectedVersion: await w.version(id), slotId: slot }).expect(200);
  await pay(id);
  await t.prisma.order.update({ where: { id }, data: { status: 'READY_FOR_PICKUP' } });
  await t.prisma.fulfillmentLeg.updateMany({ where: { orderId: id, kind: 'INBOUND' }, data: { status: 'COMPLETED' } });
  const code = (await post(c.token, `/orders/${id}/handoffs/issue`, { type: 'FACILITY_TO_CUSTOMER' }).expect(201)).body.code;
  await expire(slot);
  const verify = async () => post(w.admin, `/orders/${id}/handoffs/verify`, {
    type: 'FACILITY_TO_CUSTOMER', code, expectedVersion: await w.version(id),
  });
  assert.equal((await verify()).status, 422);
  const next = await w.slot('FACILITY_PICKUP');
  assert.equal((await replace(c.token, id, 'OUTBOUND', next)).status, 403);
  assert.equal((await replace(w.supervisor, id, 'OUTBOUND', next)).status, 200);
  assert.equal((await verify()).status, 201);
});

it('si ambos horarios vencieron, cambiar primero la recogida no permite omitir la nueva entrega', async () => {
  const c = await w.newClient('expired-both@test.local');
  const id = await w.order(c);
  const delivery = await w.slot('DRIVER_DELIVERY');
  await t.http.put(`${api}/orders/${id}/outbound`).set(bearer(c.token))
    .send({ expectedVersion: await w.version(id), slotId: delivery }).expect(200);
  const inbound = await t.prisma.fulfillmentLeg.findFirstOrThrow({ where: { orderId: id, kind: 'INBOUND' } });
  await expire(inbound.slotId!);
  await expire(delivery);
  await pay(id);
  assert.equal((await replace(w.supervisor, id, 'INBOUND', await w.slot('DRIVER_PICKUP'))).status, 200);
  assert.deepEqual((await get(c.token, id)).body.scheduling.expiredLegs, ['OUTBOUND']);
  assert.equal((await assign(id)).status, 422);
  assert.equal((await replace(w.supervisor, id, 'OUTBOUND', await w.slot('DRIVER_DELIVERY'))).status, 200);
  assert.equal((await get(c.token, id)).body.scheduling.requiresReschedule, false);
  assert.equal((await assign(id)).status, 201);
});

for (const kind of ['INBOUND', 'OUTBOUND'] as const) it('retira automáticamente y actualiza el mismo pedido: ' + kind, async () => {
  const c = await w.newClient('expired-auto-' + kind + '@test.local');
  const id = await w.order(c);
  if (kind === 'OUTBOUND') {
    const slotId = await w.slot('DRIVER_DELIVERY');
    await t.http.put(api + '/orders/' + id + '/outbound').set(bearer(c.token)).send({ expectedVersion: await w.version(id), slotId }).expect(200);
  }
  await pay(id);
  if (kind === 'OUTBOUND') {
    await t.prisma.order.update({ where: { id }, data: { status: 'READY_FOR_DELIVERY' } });
    await t.prisma.fulfillmentLeg.updateMany({ where: { orderId: id, kind: 'INBOUND' }, data: { status: 'COMPLETED' } });
  }
  const dispatch = async () => post(w.admin, '/orders/' + id + '/assign', { expectedVersion: await w.version(id), leg: kind, driverId: w.driverId });
  assert.equal((await dispatch()).status, 201);
  const leg = await t.prisma.fulfillmentLeg.findFirstOrThrow({ where: { orderId: id, kind } });
  await expire(leg.slotId!);
  const userId = (await t.prisma.driver.findUniqueOrThrow({ where: { id: w.driverId } })).userId;
  const service = t.app.get(OrderAssignmentExpiryJob);
  await service.releaseExpiredDriverAssignments();
  await service.releaseExpiredDriverAssignments();
  const current = await t.prisma.order.findUniqueOrThrow({ where: { id } });
  assert.equal(current.status, kind === 'INBOUND' ? 'CONFIRMED' : 'READY_FOR_DELIVERY');
  assert.equal(current.paymentStatus, 'PAID');
  assert.equal((await t.prisma.fulfillmentLeg.findUniqueOrThrow({ where: { id: leg.id } })).driverId, null);
  assert.equal(await t.prisma.notification.count({ where: { orderId: id, userId, title: 'Servicio retirado por horario vencido' } }), 1);
  assert.ok([403, 404].includes((await get(w.driverToken, id)).status));
  const next = await w.slot(kind === 'INBOUND' ? 'DRIVER_PICKUP' : 'DRIVER_DELIVERY');
  assert.equal((await replace(w.supervisor, id, kind, next)).status, 200);
  assert.equal((await dispatch()).status, 201);
  const refreshed = await get(w.driverToken, id).expect(200);
  assert.equal(refreshed.body.id, id);
  assert.equal(refreshed.body.legs.find((item: { kind: string }) => item.kind === kind).slotId, next);
});
