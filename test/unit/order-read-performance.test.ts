import assert from 'node:assert/strict';
import { test } from 'node:test';
import { OrdersService } from '../../src/orders/orders.service';
import { Prisma } from '../../src/generated/prisma/client';

test('el detalle consulta saldo y política en paralelo después de validar acceso', async () => {
  const service = Object.create(OrdersService.prototype) as any;
  const calls: string[] = [];
  let release!: (value: Prisma.Decimal) => void;
  service.prisma = {};
  service.loadOrder = async () => ({ id: 'order', total: '16.68', status: 'COMPLETED', legs: [] });
  service.assertCanView = () => { calls.push('access'); };
  service.paidAmount = () => { calls.push('paid'); return new Promise(resolve => { release = resolve; }); };
  service.policies = { requireActive: async () => { calls.push('policy'); return { timezone: 'America/Guayaquil', cutoffMinutes: 60 }; } };
  const pending = service.get({ id: 'customer', role: 'CLIENT' }, 'order');
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(calls, ['access', 'paid', 'policy']);
  release(new Prisma.Decimal('16.68'));
  const detail = await pending;
  assert.equal(detail.amountPaid, '16.68');
  assert.equal(detail.amountDue, '0');
});

test('un usuario sin acceso no dispara consultas de saldo ni política', async () => {
  const service = Object.create(OrdersService.prototype) as any;
  service.loadOrder = async () => ({});
  service.assertCanView = () => { throw new Error('forbidden'); };
  service.paidAmount = () => assert.fail('saldo consultado sin acceso');
  service.policies = { requireActive: () => assert.fail('política consultada sin acceso') };
  await assert.rejects(service.get({}, 'order'), /forbidden/);
});
