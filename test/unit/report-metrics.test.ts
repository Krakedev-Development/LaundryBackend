import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  punctuality,
  overdue,
  resolveRange,
  summarize,
  type LegRow,
  type OrderRow,
  type ReportRange,
} from '../../src/reports/report-metrics';

const TZ = 'America/Guayaquil'; // UTC-5, sin horario de verano

describe('rango de reportes', () => {
  it('sin fechas toma los últimos 30 días hasta hoy en la zona de la política', () => {
    // 2026-12-02 03:00 UTC todavía es 1 de diciembre en Guayaquil.
    const r = resolveRange(TZ, undefined, undefined, new Date('2026-12-02T03:00:00Z')) as ReportRange;
    assert.equal(r.to, '2026-12-01');
    assert.equal(r.from, '2026-11-02');
    assert.equal(r.days.length, 30);
    assert.equal(r.start.toISOString(), '2026-11-02T05:00:00.000Z');
    assert.equal(r.end.toISOString(), '2026-12-02T05:00:00.000Z');
  });

  it('rechaza fechas inválidas, invertidas o rangos de más de un año', () => {
    assert.equal(typeof resolveRange(TZ, '2026-02-30', '2026-03-01'), 'string');
    assert.equal(typeof resolveRange(TZ, '2026-03-02', '2026-03-01'), 'string');
    assert.equal(typeof resolveRange(TZ, '2025-01-01', '2026-03-01'), 'string');
    assert.equal(typeof resolveRange(TZ, '2026-03-01', '2026-03-01'), 'object');
  });
});

const leg = (over: Partial<LegRow>): LegRow => ({
  kind: 'OUTBOUND',
  status: 'COMPLETED',
  scheduledDate: new Date('2026-11-20T00:00:00Z'),
  slotEnd: '12:00',
  completedAt: null,
  orderCreatedAt: new Date('2026-11-19T15:00:00Z'),
  ...over,
});

describe('puntualidad', () => {
  it('compara contra el fin de la franja en la hora local', () => {
    // Fin de franja: 20/11 12:00 en Guayaquil = 17:00 UTC.
    const result = punctuality(
      [
        leg({ completedAt: new Date('2026-11-20T17:00:00Z') }),
        leg({ completedAt: new Date('2026-11-20T17:01:00Z') }),
        leg({ completedAt: new Date('2026-11-20T10:00:00Z'), slotEnd: null }),
      ],
      TZ,
    );
    assert.deepEqual(result, { completed: 3, onTime: 1, late: 1, withoutSlot: 1 });
  });

  it('cuenta como vencidos solo los tramos abiertos con la franja terminada', () => {
    const now = new Date('2026-11-20T18:00:00Z');
    const open = [
      leg({ status: 'SCHEDULED' }),
      leg({ status: 'IN_PROGRESS', slotEnd: '14:00' }),
      leg({ status: 'CANCELLED' }),
    ];
    assert.equal(overdue(open, TZ, now), 1);
  });
});

describe('resumen', () => {
  const range = resolveRange(TZ, '2026-11-20', '2026-11-21') as ReportRange;
  const order = (over: Partial<OrderRow>): OrderRow => ({
    id: 'o',
    customerId: 'c1',
    facilityId: 'f',
    mode: 'HOME_HOME',
    status: 'CONFIRMED',
    pricingStatus: 'CALCULATED',
    paymentStatus: 'PAID',
    total: 10,
    discount: 1,
    membershipDiscount: 0.5,
    logisticsFee: 2,
    tax: 1.2,
    createdAt: new Date('2026-11-20T15:00:00Z'),
    arrivedAtFacility: null,
    readyAt: null,
    weightGrams: null,
    ...over,
  });

  it('suma solo lo cobrado, excluye cancelados y agrupa por día local', () => {
    const report = summarize({
      range,
      orders: [
        order({ id: 'a' }),
        order({ id: 'b', customerId: 'c2', status: 'DELIVERED', paymentStatus: 'PARTIALLY_REFUNDED', total: 20 }),
        order({ id: 'c', status: 'CANCELLED', total: 50 }),
        order({ id: 'd', paymentStatus: 'PENDING', total: 7, createdAt: new Date('2026-11-22T02:00:00Z') }),
        order({ id: 'e', paymentStatus: 'PENDING_AMOUNT', mode: 'HOME_STORE' }),
      ],
      completedLegs: [leg({ completedAt: new Date('2026-11-21T16:00:00Z'), slotEnd: '12:00', scheduledDate: new Date('2026-11-21T00:00:00Z') })],
      openLegs: [],
      incidents: [
        { orderId: 'a', severity: 'HIGH', status: 'RESOLVED', createdAt: new Date('2026-11-20T15:00:00Z'), resolvedAt: new Date('2026-11-20T17:00:00Z') },
        { orderId: 'a', severity: 'LOW', status: 'OPEN', createdAt: new Date('2026-11-20T16:00:00Z'), resolvedAt: null },
      ],
      refunds: 5,
      firstOrderAt: new Map([
        ['c1', new Date('2026-10-01T00:00:00Z')],
        ['c2', new Date('2026-11-20T15:00:00Z')],
      ]),
    });

    assert.equal(report.orders.total, 5);
    assert.equal(report.orders.cancelled, 1);
    assert.equal(report.orders.delivered, 1);
    assert.equal(report.orders.byMode.HOME_STORE, 1);
    // 22/11 02:00 UTC es 21/11 en Guayaquil.
    assert.deepEqual(report.orders.daily, [
      { date: '2026-11-20', created: 4, delivered: 0 },
      { date: '2026-11-21', created: 1, delivered: 1 },
    ]);
    assert.equal(report.revenue.paidOrders, 2);
    assert.equal(report.revenue.collected, 30);
    assert.equal(report.revenue.net, 25);
    assert.equal(report.revenue.averageTicket, 15);
    assert.equal(report.revenue.discounts, 3);
    assert.deepEqual(report.revenue.unpaid, { orders: 1, amount: 7 });
    assert.equal(report.revenue.pendingAmount, 1);
    assert.equal(report.punctuality.delivery.onTime, 1);
    assert.equal(report.incidents.open, 1);
    assert.equal(report.incidents.ordersWithIncidents, 1);
    assert.equal(report.incidents.averageResolutionHours, 2);
    assert.deepEqual(report.customers, { active: 2, firstTime: 1, returning: 1 });
  });
});
