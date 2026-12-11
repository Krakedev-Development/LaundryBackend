import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Prisma } from '../../src/generated/prisma/client';
import { loyaltyPoints } from '../../src/points/loyalty-calculation';
const d = (n: string) => new Prisma.Decimal(n);
test('puntos por importe configurable, con redondeo final y precisión decimal', () => {
  assert.equal(loyaltyPoints(d('15.4'), d('2'), d('1')), 30);
  assert.equal(loyaltyPoints(d('20'), d('10'), d('5')), 40);
  assert.equal(loyaltyPoints(d('4.99'), d('1'), d('5')), 0);
  assert.equal(loyaltyPoints(d('5'), d('1'), d('5')), 1);
  assert.equal(loyaltyPoints(d('0.30'), d('1'), d('0.10')), 3);
  assert.equal(loyaltyPoints(d('20'), d('0'), d('5')), 0);
  assert.throws(() => loyaltyPoints(d('20'), d('1'), d('0')));
});
