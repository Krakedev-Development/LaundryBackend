import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, it } from 'node:test';
import { OrderEtaService } from '../../src/tracking/order-eta.service';
import { TrackingGateway, type OrderStatusBroadcast } from '../../src/tracking/tracking.gateway';
import { bearer, bootApp, type TestApp } from '../helpers';
import { api, buildWorld, FULL_POLICY, type Client, type World } from '../world';

// Cancelar y reprogramar desde la app del cliente: el servidor es la fuente de verdad y avisa en
// tiempo real a la web y al chofer (también al chofer que queda liberado).
let t: TestApp;
let w: World;
let emitted: OrderStatusBroadcast[] = [];
let driverUserId: string;

const post = (token: string, path: string, body: object = {}) =>
  t.http.post(`${api}${path}`).set(bearer(token)).send(body);
const put = (token: string, path: string, body: object = {}) =>
  t.http.put(`${api}${path}`).set(bearer(token)).send(body);
const reschedule = async (c: Client, id: string, body: Record<string, unknown>) =>
  put(c.token, `/orders/${id}/reschedule`, { expectedVersion: await w.version(id), ...body });
// Reprograma y comprueba el código; en el fallo muestra el mensaje del servidor.
async function rescheduleExpect(status: number, c: Client, id: string, body: Record<string, unknown>) {
  const res = await reschedule(c, id, body);
  assert.equal(res.status, status, JSON.stringify(res.body));
  return res;
}
const eventsFor = (id: string) => emitted.filter((e) => e.orderId === id);
const reserved = async (slotId: string) =>
  (await t.prisma.timeSlot.findUniqueOrThrow({ where: { id: slotId } })).reservedCount;
const legOf = (orderId: string, kind: 'INBOUND' | 'OUTBOUND') =>
  t.prisma.fulfillmentLeg.findFirstOrThrow({ where: { orderId, kind } });

async function confirmed(c: Client, over: Record<string, unknown> = {}) {
  await w.credit(c.customerId, 100);
  const id = await w.order(c, over);
  await post(c.token, `/orders/${id}/pay`, { expectedVersion: 1 }).expect(201);
  return id;
}
async function assigned(c: Client, over: Record<string, unknown> = {}) {
  const id = await confirmed(c, over);
  await post(w.admin, `/orders/${id}/assign`, {
    expectedVersion: await w.version(id), leg: 'INBOUND', driverId: w.driverId,
  }).expect(201);
  return id;
}

before(async () => {
  t = await bootApp();
  w = await buildWorld(t);
  driverUserId = (await t.prisma.driver.findUniqueOrThrow({ where: { id: w.driverId } })).userId;
  const gateway = t.app.get(TrackingGateway);
  gateway.emitOrderStatusChanged = (payload) => void emitted.push(payload);
  t.app.get(OrderEtaService).syncTrackingForStatus = () => undefined;
});
after(() => t.close());
beforeEach(() => {
  emitted = [];
});

describe('cancelación desde la app del cliente', () => {
  it('con chofer asignado cancela en el servidor y avisa al chofer', async () => {
    const c = await w.newClient('cx-cancel@test.local');
    const id = await assigned(c);
    emitted = [];
    const res = await post(c.token, `/orders/${id}/cancel`, {
      expectedVersion: await w.version(id), reason: 'Ya no necesito el servicio',
    }).expect(201);
    assert.equal(res.body.status, 'CANCELLED');
    const [event] = eventsFor(id);
    assert.equal(event?.status, 'CANCELLED');
    assert.ok((event?.driverUserIds ?? []).includes(driverUserId));
    assert.equal((await legOf(id, 'INBOUND')).status, 'CANCELLED');
  });

  it('exige un motivo', async () => {
    const c = await w.newClient('cx-cancel-reason@test.local');
    const id = await confirmed(c);
    await post(c.token, `/orders/${id}/cancel`, { expectedVersion: await w.version(id) }).expect(400);
  });
});

async function inPlant(c: Client, over: Record<string, unknown> = {}) {
  const id = await confirmed(c, over);
  await t.prisma.order.update({ where: { id }, data: { status: 'IN_PROCESS' } });
  await t.prisma.fulfillmentLeg.updateMany({ where: { orderId: id, kind: 'INBOUND' }, data: { status: 'COMPLETED' } });
  emitted = [];
  return id;
}
describe('reprogramación del cliente limitada a la salida en planta', () => {
  it('antes de llegar a planta rechaza recogida y salida sin modificar cupos, chofer ni versión', async () => {
    const c = await w.newClient('rs-assigned@test.local');
    const id = await assigned(c);
    const inbound = await legOf(id, 'INBOUND');
    const version = await w.version(id);
    const slots = [await w.slot('DRIVER_PICKUP'), await w.slot('DRIVER_DELIVERY')];
    emitted = [];
    await rescheduleExpect(403, c, id, { leg: 'INBOUND', slotId: slots[0] });
    await rescheduleExpect(403, c, id, { leg: 'OUTBOUND', slotId: slots[1] });
    assert.equal(await w.version(id), version);
    assert.equal((await legOf(id, 'INBOUND')).driverId, w.driverId);
    assert.equal((await legOf(id, 'INBOUND')).slotId, inbound.slotId);
    assert.equal(await reserved(slots[0]), 0);
    assert.equal(await reserved(slots[1]), 0);
    assert.equal(eventsFor(id).length, 0);
  });
  it('en planta cambia salida y dirección, conserva recogida y mueve los cupos', async () => {
    const c = await w.newClient('rs-plant@test.local');
    const pickupSlotId = await w.slot('DRIVER_PICKUP');
    const previous = await w.slot('DRIVER_DELIVERY');
    const id = await inPlant(c, { pickupSlotId, outbound: { slotId: previous } });
    const inbound = await legOf(id, 'INBOUND');
    const address = await t.http.post(`${api}/customers/me/addresses`).set(bearer(c.token))
      .send({ title: 'Oficina', fullAddress: 'Calle 9 #8-7', latitude: 5.001, longitude: 5.001 }).expect(201);
    const next = await w.slot('DRIVER_DELIVERY');
    const res = await rescheduleExpect(200, c, id, { leg: 'OUTBOUND', slotId: next, addressId: address.body.id });
    assert.equal(res.body.status, 'IN_PROCESS');
    assert.equal((await legOf(id, 'OUTBOUND')).addressText, 'Calle 9 #8-7');
    assert.equal((await legOf(id, 'INBOUND')).slotId, inbound.slotId);
    assert.equal(await reserved(previous), 0);
    assert.equal(await reserved(next), 1);
    assert.equal(eventsFor(id)[0]?.status, 'IN_PROCESS');
  });
  it('incluso en planta el cliente nunca reprograma la recogida', async () => {
    const c = await w.newClient('rs-inbound-denied@test.local');
    const id = await inPlant(c);
    await rescheduleExpect(409, c, id, { leg: 'INBOUND', slotId: await w.slot('DRIVER_PICKUP') });
  });
  it('sin cambios responde 400 y con otra versión 409', async () => {
    const c = await w.newClient('rs-same@test.local');
    const pickupSlotId = await w.slot('DRIVER_PICKUP');
    const first = await w.slot('DRIVER_DELIVERY');
    const id = await inPlant(c, { pickupSlotId, outbound: { slotId: first } });
    await rescheduleExpect(400, c, id, { leg: 'OUTBOUND', slotId: first });
    await put(c.token, `/orders/${id}/reschedule`, { expectedVersion: 1, leg: 'OUTBOUND', slotId: await w.slot('DRIVER_DELIVERY') }).expect(409);
  });
  it('salida vencida queda reservada a la sede aunque el bloqueo operativo esté desactivado', async () => {
    const c = await w.newClient('rs-expired-client@test.local');
    const pickupSlotId = await w.slot('DRIVER_PICKUP');
    const first = await w.slot('DRIVER_DELIVERY');
    const id = await inPlant(c, { pickupSlotId, outbound: { slotId: first } });
    await t.prisma.timeSlot.update({ where: { id: first }, data: { date: new Date('2000-01-01T00:00:00Z') } });
    const next = await w.slot('DRIVER_DELIVERY');
    const version = await w.version(id);
    for (const requireRescheduleExpiredSlots of [true, false]) {
      await post(w.admin, '/policy', { ...FULL_POLICY, requireRescheduleExpiredSlots }).expect(201);
      await rescheduleExpect(403, c, id, { leg: 'OUTBOUND', slotId: next });
    }
    assert.equal(await w.version(id), version);
    assert.equal((await legOf(id, 'OUTBOUND')).slotId, first);
    assert.equal(await reserved(first), 1);
    assert.equal(await reserved(next), 0);
    await put(w.supervisor, `/orders/${id}/reschedule`, { expectedVersion: version, leg: 'OUTBOUND', slotId: next }).expect(200);
  });
  it('no adelanta la salida al final de la recogida y sigue validando la propiedad', async () => {
    const c = await w.newClient('rs-owner@test.local');
    const other = await w.newClient('rs-other@test.local');
    const early = await w.slot('DRIVER_DELIVERY');
    const pickup = await w.slot('DRIVER_PICKUP');
    const first = await w.slot('DRIVER_DELIVERY');
    const id = await inPlant(c, { pickupSlotId: pickup, outbound: { slotId: first } });
    await rescheduleExpect(422, c, id, { leg: 'OUTBOUND', slotId: early });
    const next = await w.slot('DRIVER_DELIVERY');
    const response = await reschedule(other, id, { leg: 'OUTBOUND', slotId: next });
    assert.ok([403, 404].includes(response.status));
    await rescheduleExpect(200, c, id, { leg: 'OUTBOUND', slotId: next });
  });
});
