import { BadRequestException, ForbiddenException, Injectable } from '@nestjs/common';
import type { AuthUser } from '../common/decorators/auth.decorators';
import { nowIn } from '../common/time';
import type { Prisma } from '../generated/prisma/client';
import { PolicyService } from '../policy/policy.service';
import { PrismaService } from '../prisma/prisma.service';
import type { ReportQueryDto } from './dto/reports.dto';
import {
  PLANT_STATUSES,
  resolveRange,
  summarize,
  type LegRow,
  type ReportRange,
} from './report-metrics';

const NO_FACILITY = '00000000-0000-0000-0000-000000000000';
const MAX_EXPORT_ROWS = 5000;
const READY = ['READY_FOR_DELIVERY', 'READY_FOR_PICKUP'];
const OPEN_LEG = ['PENDING', 'SCHEDULED', 'AWAITING_HANDOFF', 'IN_PROGRESS'] as const;

const legSelect = {
  kind: true,
  status: true,
  scheduledDate: true,
  completedAt: true,
  slot: { select: { date: true, endTime: true } },
  order: { select: { createdAt: true } },
} satisfies Prisma.FulfillmentLegSelect;

type LegRecord = Prisma.FulfillmentLegGetPayload<{ select: typeof legSelect }>;

const toLeg = (l: LegRecord): LegRow => ({
  kind: l.kind,
  status: l.status,
  // La franja manda: su fecha es la operativa del tramo.
  scheduledDate: l.slot?.date ?? l.scheduledDate,
  slotEnd: l.slot?.endTime ?? null,
  completedAt: l.completedAt,
  orderCreatedAt: l.order.createdAt,
});

// Reportes de la web calculados con los datos del servidor. El supervisor solo ve su sede.
@Injectable()
export class ReportsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly policy: PolicyService,
  ) {}

  private facilityFor(actor: AuthUser, requested?: string): string | null {
    if (actor.role !== 'SUPERVISOR') return requested ?? null;
    const own = actor.facilityId ?? NO_FACILITY;
    if (requested && requested !== own)
      throw new ForbiddenException('Solo puedes ver los reportes de tu sede.');
    return own;
  }

  private async range(query: ReportQueryDto): Promise<ReportRange> {
    const timezone = (await this.policy.getActive())?.timezone ?? 'America/Guayaquil';
    const range = resolveRange(timezone, query.from, query.to);
    if (typeof range === 'string') throw new BadRequestException(range);
    return range;
  }

  async summary(actor: AuthUser, query: ReportQueryDto) {
    const facilityId = this.facilityFor(actor, query.facilityId);
    const range = await this.range(query);
    const scope: Prisma.OrderWhereInput = facilityId ? { facilityId } : {};
    const created = { gte: range.start, lt: range.end };
    const today = new Date(`${nowIn(range.timezone).date}T00:00:00Z`);

    const [orders, completedLegs, openLegs, incidents, refunds] = await Promise.all([
      this.prisma.order.findMany({
        where: { ...scope, createdAt: created },
        select: {
          id: true,
          customerId: true,
          facilityId: true,
          mode: true,
          status: true,
          pricingStatus: true,
          paymentStatus: true,
          total: true,
          discount: true,
          membershipDiscount: true,
          logisticsFee: true,
          tax: true,
          createdAt: true,
          events: {
            where: { status: { in: ['AT_FACILITY', ...READY] as never } },
            select: { status: true, createdAt: true },
            orderBy: { createdAt: 'asc' },
          },
          weights: { select: { weightGrams: true }, orderBy: { createdAt: 'desc' }, take: 1 },
        },
      }),
      this.prisma.fulfillmentLeg.findMany({
        where: { completedAt: created, order: scope },
        select: legSelect,
      }),
      // Solo los que ya deberían haber empezado: franja de hoy o anterior.
      this.prisma.fulfillmentLeg.findMany({
        where: {
          status: { in: [...OPEN_LEG] },
          slot: { date: { lte: today } },
          order: { ...scope, status: { not: 'CANCELLED' } },
        },
        select: legSelect,
      }),
      this.prisma.incident.findMany({
        where: { createdAt: created, order: scope },
        select: { orderId: true, severity: true, status: true, createdAt: true, resolvedAt: true },
      }),
      this.prisma.ledgerEntry.aggregate({
        where: { type: 'REFUND', order: { ...scope, createdAt: created } },
        _sum: { amount: true },
      }),
    ]);

    const customerIds = [...new Set(orders.map((o) => o.customerId))];
    const chargeScope: Prisma.CustomerChargeWhereInput = facilityId ? { order: scope } : {};
    const [firsts, inPlant, pendingWeighing, adjustmentsPending, charges] = await Promise.all([
      customerIds.length
        ? this.prisma.order.groupBy({
            by: ['customerId'],
            where: { customerId: { in: customerIds } },
            _min: { createdAt: true },
          })
        : Promise.resolve([]),
      this.prisma.order.count({ where: { ...scope, status: { in: PLANT_STATUSES as never } } }),
      this.prisma.order.count({
        where: { ...scope, pricingStatus: 'PENDING_WEIGHT', status: { not: 'CANCELLED' } },
      }),
      this.prisma.priceAdjustment.count({ where: { status: 'PENDING_CUSTOMER', order: scope } }),
      this.prisma.customerCharge.aggregate({
        where: { status: 'PENDING', ...chargeScope },
        _count: true,
        _sum: { amount: true },
      }),
    ]);

    const report = summarize({
      range,
      orders: orders.map((o) => ({
        ...o,
        total: Number(o.total),
        discount: Number(o.discount),
        membershipDiscount: Number(o.membershipDiscount),
        logisticsFee: Number(o.logisticsFee),
        tax: Number(o.tax),
        arrivedAtFacility: o.events.find((e) => e.status === 'AT_FACILITY')?.createdAt ?? null,
        readyAt: o.events.find((e) => READY.includes(e.status))?.createdAt ?? null,
        weightGrams: o.weights[0]?.weightGrams ?? null,
      })),
      completedLegs: completedLegs.map(toLeg),
      openLegs: openLegs.map(toLeg),
      incidents,
      refunds: Math.abs(Number(refunds._sum.amount ?? 0)),
      firstOrderAt: new Map(firsts.map((f) => [f.customerId, f._min.createdAt!])),
    });

    return {
      ...report,
      facilityId,
      generatedAt: new Date().toISOString(),
      current: {
        inPlant,
        pendingWeighing,
        adjustmentsPending,
        chargesPending: { count: charges._count, amount: Number(charges._sum.amount ?? 0) },
      },
      byFacility: facilityId ? [] : await this.byFacility(orders),
    };
  }

  // Comparativo entre sedes (solo administrador sin filtro de sede).
  private async byFacility(
    orders: { facilityId: string; status: string; paymentStatus: string; total: Prisma.Decimal }[],
  ) {
    const facilities = await this.prisma.facility.findMany({
      where: { id: { in: [...new Set(orders.map((o) => o.facilityId))] } },
      select: { id: true, name: true },
      orderBy: { name: 'asc' },
    });
    return facilities.map((f) => {
      const mine = orders.filter((o) => o.facilityId === f.id);
      const paid = mine.filter(
        (o) => o.status !== 'CANCELLED' && ['PAID', 'PARTIALLY_REFUNDED'].includes(o.paymentStatus),
      );
      return {
        facilityId: f.id,
        name: f.name,
        orders: mine.length,
        delivered: mine.filter((o) => o.status === 'DELIVERED' || o.status === 'COMPLETED').length,
        cancelled: mine.filter((o) => o.status === 'CANCELLED').length,
        collected: Math.round(paid.reduce((acc, o) => acc + Number(o.total), 0) * 100) / 100,
      };
    });
  }

  // Filas para exportar: una por solicitud creada en el rango.
  async orders(actor: AuthUser, query: ReportQueryDto) {
    const facilityId = this.facilityFor(actor, query.facilityId);
    const range = await this.range(query);
    const rows = await this.prisma.order.findMany({
      where: { ...(facilityId ? { facilityId } : {}), createdAt: { gte: range.start, lt: range.end } },
      orderBy: { createdAt: 'asc' },
      take: MAX_EXPORT_ROWS + 1,
      select: {
        number: true,
        createdAt: true,
        mode: true,
        status: true,
        pricingStatus: true,
        paymentStatus: true,
        total: true,
        customer: { select: { user: { select: { name: true } } } },
        facility: { select: { name: true } },
        legs: { where: { kind: 'OUTBOUND' }, select: { completedAt: true } },
      },
    });
    return {
      range: { from: range.from, to: range.to, timezone: range.timezone },
      truncated: rows.length > MAX_EXPORT_ROWS,
      rows: rows.slice(0, MAX_EXPORT_ROWS).map((o) => ({
        number: o.number,
        createdAt: o.createdAt.toISOString(),
        customerName: o.customer.user.name,
        facilityName: o.facility.name,
        mode: o.mode,
        status: o.status,
        pricingStatus: o.pricingStatus,
        paymentStatus: o.paymentStatus,
        total: Number(o.total),
        deliveredAt: o.legs[0]?.completedAt?.toISOString() ?? null,
      })),
    };
  }
}
