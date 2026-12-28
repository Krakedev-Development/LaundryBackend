import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ForbiddenException } from '@nestjs/common';
import { OrdersService } from '../../src/orders/orders.service';

function setup(role: string, slot: 'missing' | 'expired' | 'future', status = 'READY_FOR_DELIVERY') {
  const selected = new Error('Reached slot eligibility checks');
  const leg = {
    kind: 'OUTBOUND', status: 'PENDING', slotId: slot === 'missing' ? null : 'old',
    slot: slot === 'missing' ? null : { date: new Date(slot === 'expired' ? '2000-01-01' : '2099-01-01'), startTime: '08:00', endTime: '10:00' },
  };
  const service = Object.create(OrdersService.prototype) as OrdersService;
  Object.assign(service, {
    loadOrder: async () => ({ id: 'order', version: 1, status, facilityId: 'site', mode: 'HOME_HOME', legs: [{ kind: 'INBOUND', slot: null }, leg] }),
    assertCanView() {}, assertVersion() {},
    policies: { requireActive: async () => ({ timezone: 'America/Guayaquil' }), requireParam: async () => 60 },
    usableSlot: async () => { throw selected; },
  });
  const call = () => service.reschedule({ role } as never, 'order', { leg: 'OUTBOUND', slotId: 'next', expectedVersion: 1 });
  return { call, selected };
}

for (const role of ['ADMIN', 'SUPERVISOR']) {
  for (const slot of ['missing', 'expired'] as const) test(`${role} puede elegir cupo para una salida ${slot}`, async () => {
    const { call, selected } = setup(role, slot);
    await assert.rejects(call, error => error === selected);
  });
  test(`${role} no sustituye una franja vigente por esta acción`, async () => {
    await assert.rejects(setup(role, 'future').call, ForbiddenException);
  });
  test(`${role} no programa una salida sin horario antes de llegar a planta`, async () => {
    await assert.rejects(setup(role, 'missing', 'CONFIRMED').call, ForbiddenException);
  });
}
test('el cliente no puede sustituir una franja vencida', async () => {
  await assert.rejects(setup('CLIENT', 'expired').call, ForbiddenException);
});
test('el conductor no puede programar salidas', async () => {
  await assert.rejects(setup('DRIVER', 'missing').call, ForbiddenException);
});
