import assert from 'node:assert/strict';
import { it } from 'node:test';
import { expiredScheduledLegs, slotHasEnded } from '../../src/orders/expired-slots';

it('el vencimiento usa la zona de la política y comienza al terminar la franja', () => {
  const slot = { date: new Date('2026-12-09T00:00:00Z'), endTime: '12:00' };
  assert.equal(slotHasEnded(slot, 'America/Guayaquil', new Date('2026-12-09T16:59:59Z')), false);
  assert.equal(slotHasEnded(slot, 'America/Guayaquil', new Date('2026-12-09T17:00:00Z')), true);
  assert.equal(slotHasEnded(slot, 'UTC', new Date('2026-12-09T16:59:59Z')), true);
});

it('solo exige reprogramar tramos pendientes, sin bloquear traslados iniciados ni completados', () => {
  const slot = { date: new Date('2026-12-09T00:00:00Z'), endTime: '12:00' };
  for (const status of ['PENDING', 'SCHEDULED', 'IN_PROGRESS', 'AWAITING_HANDOFF', 'COMPLETED', 'CANCELLED']) {
    assert.deepEqual(expiredScheduledLegs([{ kind: 'OUTBOUND', status, slot }], 'America/Guayaquil', new Date('2026-12-10T00:00:00Z')),
      ['PENDING', 'SCHEDULED'].includes(status) ? ['OUTBOUND'] : []);
  }
});
