import { nowIn, zonedToUtc } from '../common/time';

// Cálculos puros de los reportes. El servicio trae las filas de la base y aquí se resumen, para
// poder probar las reglas sin base de datos. Las fechas operativas son días del calendario en la
// zona horaria de la política.

const DAY_MS = 86_400_000;
const GRAMS_PER_LB = 453.59237;
export const MAX_RANGE_DAYS = 366;

export type Stage =
  | 'PAYMENT'
  | 'PICKUP'
  | 'PLANT'
  | 'DELIVERY'
  | 'DELIVERED'
  | 'HELD'
  | 'CANCELLED';

const STAGE_OF: Record<string, Stage> = {
  PAYMENT_PENDING: 'PAYMENT',
  CONFIRMED: 'PICKUP',
  PICKUP_ASSIGNED: 'PICKUP',
  HEADING_TO_PICKUP: 'PICKUP',
  ARRIVED_FOR_PICKUP: 'PICKUP',
  PICKED_UP: 'PICKUP',
  HEADING_TO_FACILITY: 'PICKUP',
  AT_FACILITY: 'PLANT',
  WEIGHING: 'PLANT',
  INSPECTION: 'PLANT',
  PRICING_PENDING: 'PLANT',
  CUSTOMER_APPROVAL_PENDING: 'PLANT',
  IN_PROCESS: 'PLANT',
  QUALITY_CONTROL: 'PLANT',
  READY_FOR_DELIVERY: 'DELIVERY',
  READY_FOR_PICKUP: 'DELIVERY',
  DELIVERY_ASSIGNED: 'DELIVERY',
  OUT_FOR_DELIVERY: 'DELIVERY',
  ARRIVED_FOR_DELIVERY: 'DELIVERY',
  DELIVERED: 'DELIVERED',
  COMPLETED: 'DELIVERED',
  INCIDENT: 'HELD',
  CANCELLED: 'CANCELLED',
};

export const stageOf = (status: string): Stage => STAGE_OF[status] ?? 'PICKUP';

export const PLANT_STATUSES = Object.keys(STAGE_OF).filter((s) => STAGE_OF[s] === 'PLANT');

// Estados de pago que cuentan como cobrados (el reembolso parcial se descuenta aparte).
export const PAID_STATUSES = ['PAID', 'PARTIALLY_REFUNDED'];

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export function addDays(date: string, days: number): string {
  const [y, m, d] = date.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d) + days * DAY_MS).toISOString().slice(0, 10);
}

function daysBetween(from: string, to: string) {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / DAY_MS);
}

function isRealDate(date: string) {
  return DATE_RE.test(date) && new Date(`${date}T00:00:00Z`).toISOString().slice(0, 10) === date;
}

export interface ReportRange {
  from: string;
  to: string;
  timezone: string;
  // Instantes UTC: [start, end).
  start: Date;
  end: Date;
  days: string[];
}

/**
 * Rango de días inclusivo. Sin fechas: los últimos 30 días hasta hoy. Devuelve un mensaje de
 * error en lugar de lanzar para que el servicio decida la respuesta.
 */
export function resolveRange(
  timezone: string,
  from?: string,
  to?: string,
  now = new Date(),
): ReportRange | string {
  const today = nowIn(timezone, now).date;
  const end = to ?? today;
  const start = from ?? addDays(end, -29);
  if (!isRealDate(start) || !isRealDate(end)) return 'Las fechas deben tener el formato AAAA-MM-DD.';
  const span = daysBetween(start, end);
  if (span < 0) return 'La fecha inicial no puede ser posterior a la final.';
  if (span + 1 > MAX_RANGE_DAYS) return `El rango no puede superar ${MAX_RANGE_DAYS} días.`;
  return {
    from: start,
    to: end,
    timezone,
    start: zonedToUtc(start, '00:00', timezone),
    end: zonedToUtc(addDays(end, 1), '00:00', timezone),
    days: Array.from({ length: span + 1 }, (_, i) => addDays(start, i)),
  };
}

const round = (value: number, digits = 2) => {
  const f = 10 ** digits;
  return Math.round(value * f) / f;
};
const average = (values: number[]) =>
  values.length ? round(values.reduce((a, b) => a + b, 0) / values.length, 1) : null;
const hoursBetween = (a: Date, b: Date) => (b.getTime() - a.getTime()) / 3_600_000;

// ---- Filas que entrega el servicio

export interface OrderRow {
  id: string;
  customerId: string;
  facilityId: string;
  mode: string;
  status: string;
  pricingStatus: string;
  paymentStatus: string;
  total: number;
  discount: number;
  membershipDiscount: number;
  logisticsFee: number;
  tax: number;
  createdAt: Date;
  // Primer AT_FACILITY y primer READY_FOR_* (tiempo en planta).
  arrivedAtFacility: Date | null;
  readyAt: Date | null;
  // Último pesaje registrado.
  weightGrams: number | null;
}

export interface LegRow {
  kind: 'INBOUND' | 'OUTBOUND';
  status: string;
  scheduledDate: Date | null;
  slotEnd: string | null;
  completedAt: Date | null;
  orderCreatedAt: Date;
}

export interface IncidentRow {
  orderId: string;
  severity: string;
  status: string;
  createdAt: Date;
  resolvedAt: Date | null;
}

// Fin de la franja prometida como instante UTC; null si el tramo no tiene franja.
export function promisedEnd(leg: Pick<LegRow, 'scheduledDate' | 'slotEnd'>, timezone: string) {
  if (!leg.scheduledDate || !leg.slotEnd) return null;
  return zonedToUtc(leg.scheduledDate.toISOString().slice(0, 10), leg.slotEnd, timezone);
}

export interface Punctuality {
  completed: number;
  onTime: number;
  late: number;
  withoutSlot: number;
}

/** Tramos completados dentro del rango: a tiempo si terminaron antes del fin de su franja. */
export function punctuality(legs: LegRow[], timezone: string): Punctuality {
  const result = { completed: 0, onTime: 0, late: 0, withoutSlot: 0 };
  for (const leg of legs) {
    if (!leg.completedAt) continue;
    result.completed++;
    const end = promisedEnd(leg, timezone);
    if (!end) result.withoutSlot++;
    else if (leg.completedAt.getTime() <= end.getTime()) result.onTime++;
    else result.late++;
  }
  return result;
}

/** Tramos abiertos cuya franja ya terminó. */
export function overdue(legs: LegRow[], timezone: string, now = new Date()) {
  return legs.filter((leg) => {
    if (leg.completedAt || leg.status === 'COMPLETED' || leg.status === 'CANCELLED') return false;
    const end = promisedEnd(leg, timezone);
    return end !== null && end.getTime() < now.getTime();
  }).length;
}

export interface SummaryInput {
  range: ReportRange;
  orders: OrderRow[];
  // Tramos completados dentro del rango (de pedidos creados en cualquier fecha).
  completedLegs: LegRow[];
  // Tramos abiertos con franja vencida o por vencer.
  openLegs: LegRow[];
  incidents: IncidentRow[];
  refunds: number;
  // Primer pedido histórico de cada cliente con pedidos en el rango.
  firstOrderAt: Map<string, Date>;
  now?: Date;
}

export function summarize(input: SummaryInput) {
  const { range, orders, completedLegs, openLegs, incidents } = input;
  const tz = range.timezone;
  const now = input.now ?? new Date();
  const dayOf = (at: Date) => nowIn(tz, at).date;

  // Volumen
  const byStage: Record<Stage, number> = {
    PAYMENT: 0, PICKUP: 0, PLANT: 0, DELIVERY: 0, DELIVERED: 0, HELD: 0, CANCELLED: 0,
  };
  const byMode: Record<string, number> = { HOME_HOME: 0, HOME_STORE: 0 };
  for (const o of orders) {
    byStage[stageOf(o.status)]++;
    byMode[o.mode] = (byMode[o.mode] ?? 0) + 1;
  }
  const delivered = completedLegs.filter((l) => l.kind === 'OUTBOUND' && l.completedAt);
  const daily = range.days.map((date) => ({ date, created: 0, delivered: 0 }));
  const dayIndex = new Map(range.days.map((d, i) => [d, i]));
  for (const o of orders) {
    const i = dayIndex.get(dayOf(o.createdAt));
    if (i !== undefined) daily[i].created++;
  }
  for (const l of delivered) {
    const i = dayIndex.get(dayOf(l.completedAt!));
    if (i !== undefined) daily[i].delivered++;
  }

  // Ingresos: pedidos creados en el rango, pagados y no cancelados.
  const live = orders.filter((o) => o.status !== 'CANCELLED');
  const paid = live.filter((o) => PAID_STATUSES.includes(o.paymentStatus));
  const sum = (rows: OrderRow[], pick: (o: OrderRow) => number) =>
    round(rows.reduce((acc, o) => acc + pick(o), 0));
  const collected = sum(paid, (o) => o.total);
  const unpaid = live.filter((o) => o.paymentStatus === 'PENDING');

  // Incidencias
  const bySeverity: Record<string, number> = { LOW: 0, MEDIUM: 0, HIGH: 0, CRITICAL: 0 };
  for (const i of incidents) bySeverity[i.severity] = (bySeverity[i.severity] ?? 0) + 1;
  const resolved = incidents.filter((i) => i.status === 'RESOLVED' || i.status === 'CLOSED');
  const ordersWithIncidents = new Set(incidents.map((i) => i.orderId)).size;

  // Planta
  const weighed = orders.filter((o) => o.weightGrams !== null);
  const plantHours = orders
    .filter((o) => o.arrivedAtFacility && o.readyAt && o.readyAt >= o.arrivedAtFacility)
    .map((o) => hoursBetween(o.arrivedAtFacility!, o.readyAt!));

  // Clientes
  const customers = new Set(orders.map((o) => o.customerId));
  let firstTime = 0;
  for (const id of customers) {
    const first = input.firstOrderAt.get(id);
    if (first && first >= range.start) firstTime++;
  }

  const pickupLegs = completedLegs.filter((l) => l.kind === 'INBOUND');
  return {
    range: { from: range.from, to: range.to, timezone: tz },
    orders: {
      total: orders.length,
      delivered: byStage.DELIVERED,
      cancelled: byStage.CANCELLED,
      held: byStage.HELD,
      inProgress: byStage.PAYMENT + byStage.PICKUP + byStage.PLANT + byStage.DELIVERY,
      byStage,
      byMode,
      daily,
    },
    punctuality: {
      pickup: punctuality(pickupLegs, tz),
      delivery: punctuality(delivered, tz),
      overdueNow: {
        pickup: overdue(openLegs.filter((l) => l.kind === 'INBOUND'), tz, now),
        delivery: overdue(openLegs.filter((l) => l.kind === 'OUTBOUND'), tz, now),
      },
      // Desde la solicitud hasta la entrega al cliente, de las entregas del rango.
      averageCycleHours: average(delivered.map((l) => hoursBetween(l.orderCreatedAt, l.completedAt!))),
    },
    revenue: {
      paidOrders: paid.length,
      collected,
      refunds: round(input.refunds),
      net: round(collected - input.refunds),
      averageTicket: paid.length ? round(collected / paid.length) : 0,
      discounts: sum(paid, (o) => o.discount + o.membershipDiscount),
      logisticsFees: sum(paid, (o) => o.logisticsFee),
      tax: sum(paid, (o) => o.tax),
      unpaid: { orders: unpaid.length, amount: sum(unpaid, (o) => o.total) },
      pendingAmount: live.filter((o) => o.paymentStatus === 'PENDING_AMOUNT').length,
    },
    incidents: {
      total: incidents.length,
      open: incidents.length - resolved.length,
      resolved: resolved.length,
      bySeverity,
      ordersWithIncidents,
      averageResolutionHours: average(
        resolved.filter((i) => i.resolvedAt).map((i) => hoursBetween(i.createdAt, i.resolvedAt!)),
      ),
    },
    plant: {
      weighedOrders: weighed.length,
      weighedLb: round(weighed.reduce((acc, o) => acc + o.weightGrams!, 0) / GRAMS_PER_LB, 1),
      averagePlantHours: average(plantHours),
    },
    customers: {
      active: customers.size,
      firstTime,
      returning: customers.size - firstTime,
    },
  };
}

export type ReportSummary = ReturnType<typeof summarize>;
