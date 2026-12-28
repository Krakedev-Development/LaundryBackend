import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
  UnprocessableEntityException,
} from '@nestjs/common';
import type { AuthUser } from '../common/decorators/auth.decorators';
import { zonedToUtc } from '../common/time';
import { expiredScheduledLegs, slotHasEnded } from './expired-slots';
import {
  Prisma,
  type BusinessPolicy,
  type OrderStatus,
  type TimeSlot,
} from '../generated/prisma/client';
import { CustomersService } from '../customers/customers.service';
import { coverWeight, remainingIncludedLb } from '../customers/included-weight';
import { currentWeekStart, isMembershipActive } from '../customers/membership.util';
import { pointInPolygon, type LatLng } from '../geo/geo.service';
import { PolicyService } from '../policy/policy.service';
import { promotionIsCurrent } from '../catalog/promotion-window';
import { PrismaService } from '../prisma/prisma.service';
import { SlotsService } from '../slots/slots.service';
import { NotificationsService } from '../notifications/notifications.service';
import { PointsService } from '../points/points.service';
import { WalletService } from '../wallet/wallet.service';
import type {
  AssignDriverDto,
  CancelOrderDto,
  CreateOrderDto,
  FailedPickupDto,
  ListOrdersQuery,
  ListTransferProofsQuery,
  RescheduleOrderDto,
  ReviewTransferProofDto,
  ScheduleInboundDto,
  ScheduleOutboundDto,
  TransitionDto,
} from './dto/orders.dto';
import { detectImageMime } from '../kyc/image-type';
import { $Enums } from '../generated/prisma/client';
import {
  CLIENT_CANCELLABLE,
  findTransition,
  legKindFor,
  STAFF_CANCELLABLE,
  TRANSITIONS,
  type Gate,
} from './order-state-machine';
import { parseStatusFilter } from './order-status-filter';
import { computePricing } from './pricing';
import { trackingLegFor } from './tracking';
import { evaluateDriverCandidates } from './driver-candidates.util';
import {
  isLiveCustomerTrackingStatus,
  isLocationFresh,
  liveTrackingLegFor,
} from '../tracking/tracking.constants';
import { TrackingGateway } from '../tracking/tracking.gateway';
import { OrderEtaService } from '../tracking/order-eta.service';
import { MapboxDirectionsService } from '../tracking/mapbox-directions.service';

const D = Prisma.Decimal;
type Tx = Prisma.TransactionClient;
export const MAX_TRANSFER_PROOF_BYTES = 6 * 1024 * 1024;

const TRANSFER_PROOF_SELECT = {
  id: true,
  orderId: true,
  customerId: true,
  amount: true,
  referenceNumber: true,
  status: true,
  mimeType: true,
  sizeBytes: true,
  rejectionReason: true,
  reviewedById: true,
  reviewedAt: true,
  createdAt: true,
} satisfies Prisma.TransferProofSelect;

const ORDER_INCLUDE = {
  items: {
    include: {
      garment: { select: { id: true, name: true, icon: true } },
      service: { select: { id: true, name: true } },
    },
  },
  extras: {
    include: {
      extra: { select: { id: true, name: true } },
    },
  },
  legs: { include: { slot: true, driver: { select: { userId: true } } }, orderBy: { kind: 'asc' } },
  events: { orderBy: { createdAt: 'asc' } },
  transferProofs: { select: TRANSFER_PROOF_SELECT, orderBy: { createdAt: 'desc' } },
  weightTier: { select: { id: true, name: true } },
  facility: { select: { id: true, name: true, address: true } },
  customer: {
    select: {
      id: true,
      userId: true,
      membershipPlan: { select: { id: true, name: true } },
      user: { select: { name: true, email: true, phone: true } },
    },
  },
} satisfies Prisma.OrderInclude;
export type FullOrder = Prisma.OrderGetPayload<{ include: typeof ORDER_INCLUDE }>;

const GATE_OWNER: Record<Exclude<Gate, 'NONE'>, string> = {
  PAYMENT: 'pago',
  ASSIGNMENT: 'despacho (asignación de chofer)',
  HANDOFF: 'verificación de custodia',
  WEIGHING: 'pesaje',
  ADJUSTMENT: 'ajustes de precio',
};

const EXPIRY_BATCH_SIZE = 200;
// Tope alto a propósito: el cursor se reinicia en cada corrida, así que un tope bajo dejaría sin
// revisar a los pedidos de id mayor si hubiera muchos asignados con franja de hoy o ayer.
const EXPIRY_MAX_BATCHES_PER_RUN = 50;

const ymd = (d: Date) => d.toISOString().slice(0, 10);

@Injectable()
export class OrdersService {
  private expiryTimer?: ReturnType<typeof setInterval>;
  private expiryRunning = false;
  onApplicationBootstrap() {
    if (process.env.ORDER_EXPIRY_JOB === 'off') return;
    const run = () => void this.releaseExpiredDriverAssignments().catch(error => new Logger('OrderExpiry').error(error));
    run();
    this.expiryTimer = setInterval(run, 30_000);
    this.expiryTimer.unref();
  }
  onModuleDestroy() { if (this.expiryTimer) clearInterval(this.expiryTimer); }

  /** No interrumpe recorridos iniciados ni libera reservas o pagos. */
  async releaseExpiredDriverAssignments() {
    if (this.expiryRunning) return;
    this.expiryRunning = true;
    try {
      const policy = await this.policies.requireActive();
      // Ninguna franja con fecha local posterior a "mañana UTC" puede haber terminado en ninguna zona
      // horaria (UTC-12 a UTC+14), por lo que el prefiltro por fecha nunca descarta un pedido vencido.
      const tomorrowUtc = new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), new Date().getUTCDate() + 1));
      let lastId: string | undefined;
      for (let batch = 0; batch < EXPIRY_MAX_BATCHES_PER_RUN; batch++) {
        const orders = await this.prisma.order.findMany({
          where: {
            status: { in: ['PICKUP_ASSIGNED', 'DELIVERY_ASSIGNED'] },
            legs: { some: { status: 'SCHEDULED', driverId: { not: null }, slotId: { not: null }, slot: { date: { lte: tomorrowUtc } } } },
            ...(lastId ? { id: { gt: lastId } } : {}),
          },
          select: {
            id: true,
            number: true,
            status: true,
            version: true,
            legs: { select: { id: true, kind: true, status: true, driverId: true, driver: { select: { userId: true } }, slot: { select: { date: true, endTime: true } } } },
          },
          orderBy: { id: 'asc' },
          take: EXPIRY_BATCH_SIZE,
        });
        if (!orders.length) break;
        lastId = orders[orders.length - 1].id;
        await this.releaseExpiredBatch(orders, policy.timezone);
        if (orders.length < EXPIRY_BATCH_SIZE) break;
      }
    } finally { this.expiryRunning = false; }
  }

  /**
   * El guard de versión (`version` + `status` en el updateMany) evita la doble escritura cuando
   * varias réplicas barren el mismo pedido: solo una consigue actualizar la fila y las demás la omiten.
   */
  private async releaseExpiredBatch(
    orders: Array<{
      id: string;
      number: number | string;
      status: OrderStatus;
      version: number;
      legs: Array<{
        id: string;
        kind: 'INBOUND' | 'OUTBOUND';
        status: string;
        driverId: string | null;
        driver: { userId: string } | null;
        slot: { date: Date; endTime: string } | null;
      }>;
    }>,
    timezone: string,
  ) {
    for (const order of orders) {
      const kind = order.status === 'PICKUP_ASSIGNED' ? 'INBOUND' : 'OUTBOUND';
      const leg = order.legs.find(item => item.kind === kind);
      if (!leg?.driverId || !leg.driver || leg.status !== 'SCHEDULED' || !leg.slot || !slotHasEnded(leg.slot, timezone)) continue;
      const userId = leg.driver.userId;
      const status = kind === 'INBOUND' ? 'CONFIRMED' : 'READY_FOR_DELIVERY';
      const updated = await this.prisma.$transaction(async tx => {
        const result = await tx.order.updateMany({ where: { id: order.id, version: order.version, status: order.status }, data: { status, version: { increment: 1 } } });
        if (!result.count) return null;
        await tx.fulfillmentLeg.update({ where: { id: leg.id }, data: { driverId: null } });
        await tx.orderEvent.create({ data: { orderId: order.id, status, title: 'Asignación retirada por horario vencido', description: 'La sede debe reprogramar y asignar nuevamente el servicio.' } });
        await this.notifications.notifyUser(tx, userId, { orderId: order.id, category: 'ORDER_STATUS', title: 'Servicio retirado por horario vencido', body: 'La franja del pedido #' + order.number + ' terminó. Se retiró de tu bandeja; la sede coordinará la reprogramación.', data: { type: 'ORDER_ASSIGNMENT_EXPIRED', orderId: order.id, leg: kind } });
        return this.loadOrder(order.id, tx);
      });
      if (updated) this.notifyOrderRealtimeStatus(updated, [userId]);
    }
  }
  constructor(
    private readonly prisma: PrismaService,
    private readonly policies: PolicyService,
    private readonly slots: SlotsService,
    private readonly customers: CustomersService,
    private readonly wallet: WalletService,
    private readonly notifications: NotificationsService,
    private readonly points: PointsService,
    @Optional() private readonly trackingGateway?: TrackingGateway,
    @Optional() private readonly orderEta?: OrderEtaService,
    @Optional() private readonly directions?: MapboxDirectionsService,
  ) {}

  // ------------------------------------------------------------------ Creación

  async create(user: AuthUser, dto: CreateOrderDto, idempotencyKey?: string) {
    const scopedKey = idempotencyKey ? `${user.id}:${idempotencyKey}` : undefined;
    if (scopedKey) {
      const prev = await this.prisma.idempotencyKey.findUnique({
        where: { key: scopedKey },
      });
      if (prev) return prev.responseBody;
    }

    const hasItems = !!dto.items?.length;
    if (hasItems === (dto.weightTierId !== undefined))
      throw new BadRequestException(
        'Envía exactamente uno: items (precio fijo) o weightTierId (bolsa del servicio por peso).',
      );

    const customer = await this.customers.customerOf(user);
    const policy = await this.policies.requireActive();

    if (policy.blockNewOrdersOnCharges) {
      const pending = await this.prisma.customerCharge.count({
        where: { customerId: customer.id, status: 'PENDING' },
      });
      if (pending > 0)
        throw new ConflictException(
          'Tienes cargos pendientes; debes saldarlos antes de crear un pedido.',
        );
    }

    const facility = await this.prisma.facility.findUnique({
      where: { id: dto.facilityId },
      include: { zone: true },
    });
    if (!facility || !facility.active || !facility.zone.active)
      throw new NotFoundException('La sede no existe o está inactiva.');

    const pickup = await this.ownedAddress(customer.id, dto.pickupAddressId);
    this.assertCoverage(facility.zone.polygon, pickup);

    const pickupSlot = await this.usableSlot(
      this.prisma,
      dto.pickupSlotId,
      'DRIVER_PICKUP',
      facility.id,
      policy.timezone,
    );

    // Tramo de salida.
    let outbound: {
      method: 'DRIVER' | 'CUSTOMER';
      addressText: string;
      latitude: Prisma.Decimal | number;
      longitude: Prisma.Decimal | number;
      slot: TimeSlot | null;
    };
    if (dto.mode === 'HOME_HOME') {
      const addr = dto.outbound?.addressId
        ? await this.ownedAddress(customer.id, dto.outbound.addressId)
        : pickup;
      this.assertCoverage(facility.zone.polygon, addr);
      outbound = {
        method: 'DRIVER',
        addressText: addr.fullAddress,
        latitude: addr.latitude,
        longitude: addr.longitude,
        slot: dto.outbound?.slotId
          ? await this.usableSlot(this.prisma, dto.outbound.slotId, 'DRIVER_DELIVERY', facility.id, policy.timezone)
          : null,
      };
    } else {
      if (dto.outbound?.addressId)
        throw new BadRequestException('El retiro en sede no admite dirección de entrega.');
      if (policy.requireStorePickupSlot && !dto.outbound?.slotId)
        throw new UnprocessableEntityException(
          'La política exige elegir franja de retiro en sede al crear el pedido.',
        );
      outbound = {
        method: 'CUSTOMER',
        addressText: facility.address,
        latitude: facility.latitude,
        longitude: facility.longitude,
        slot: dto.outbound?.slotId
          ? await this.usableSlot(this.prisma, dto.outbound.slotId, 'FACILITY_PICKUP', facility.id, policy.timezone)
          : null,
      };
    }

    if (outbound.slot) this.assertDeliveryAfterPickup(pickupSlot, outbound.slot);

    // Catálogo y precios: siempre desde la base de datos.
    const lines = await this.priceLines(dto);
    const extras = dto.extraIds?.length
      ? await this.activeExtras(dto.extraIds)
      : [];
    const now = new Date();
    const promotion = dto.promotionCode
      ? await this.findPromotion(dto.promotionCode, customer.id)
      : null;
    const plan =
      isMembershipActive(customer, now) && customer.membershipPlanId
        ? await this.prisma.membershipPlan.findUnique({ where: { id: customer.membershipPlanId } })
        : null;
    const activePlan = plan?.active ? plan : null;

    const perWeight = !hasItems;
    const tier = perWeight ? await this.activeWeightTier(dto.weightTierId!) : null;
    const pricePerPound = tier ? new D(tier.pricePerPound) : undefined;
    // Peso incluido de la membresía: cubre libras con la bolsa del periodo y esas no se cobran.
    const includedLb = tier
      ? coverWeight(
          new D(tier.estimatedWeightLb),
          await remainingIncludedLb(this.prisma, customer.id, now),
        )
      : new D(0);
    const taxRate = new D(await this.policies.requireParam('taxRate', policy));
    const taxIncluded = await this.policies.requireParam('taxIncluded', policy);
    const pickupFee = new D(await this.policies.requireParam('pickupFee', policy));
    const deliveryFee =
      dto.mode === 'HOME_HOME'
        ? new D(await this.policies.requireParam('deliveryFee', policy))
        : new D(0);

    let freeLogisticsApplied = false;
    const weekStart = currentWeekStart(policy.timezone, now);
    if (activePlan) {
      if (activePlan.weeklyPickups === null) {
        freeLogisticsApplied = true;
      } else if (activePlan.weeklyPickups > 0) {
        const usedFree = await this.prisma.order.count({
          where: {
            customerId: customer.id,
            freeLogisticsApplied: true,
            status: { not: 'CANCELLED' },
            createdAt: { gte: weekStart },
          },
        });
        freeLogisticsApplied = usedFree < activePlan.weeklyPickups;
      }
    }

    const price = computePricing({
      items: lines,
      weightLb: tier ? new D(tier.estimatedWeightLb).sub(includedLb) : undefined,
      pricePerPound,
      extras: extras.map((e) => new D(e.price)),
      membershipPercent: activePlan ? new D(activePlan.garmentDiscountPercent) : new D(0),
      promotion:
        promotion && promotionIsCurrent(promotion, now, policy.timezone)
          ? { type: promotion.discountType, value: new D(promotion.discountValue) }
          : null,
      logisticsFee: freeLogisticsApplied ? new D(0) : pickupFee.add(deliveryFee),
      taxRate,
      taxIncluded,
    });
    if (promotion) {
      if (!promotionIsCurrent(promotion, now, policy.timezone))
        throw new UnprocessableEntityException('La promoción no está vigente.');
      if (promotion.firstOrderOnly) {
        const prior = await this.prisma.order.count({
          where: { customerId: customer.id, status: { not: 'CANCELLED' } },
        });
        if (prior > 0)
          throw new UnprocessableEntityException(
            'Esta promoción aplica únicamente para tu primera orden.',
          );
      }
      if (promotion.maxUsesPerCustomer != null) {
        const usedByCustomer = await this.prisma.order.count({
          where: {
            promotionId: promotion.id,
            customerId: customer.id,
            status: { not: 'CANCELLED' },
          },
        });
        if (usedByCustomer >= promotion.maxUsesPerCustomer)
          throw new UnprocessableEntityException(
            'Ya alcanzaste el límite de usos para esta promoción.',
          );
      }
      if (promotion.minOrderAmount && price.merchandiseNet.add(price.discount).lt(promotion.minOrderAmount))
        throw new UnprocessableEntityException(
          `La promoción requiere un monto mínimo de ${promotion.minOrderAmount.toString()}.`,
        );
    }
    // Sin monto mínimo configurado, no se impone ninguno.
    if (policy.minimumOrderAmount && price.merchandiseNet.lt(policy.minimumOrderAmount))
      throw new UnprocessableEntityException(
        `El monto mínimo de pedido es ${policy.minimumOrderAmount.toString()}.`,
      );

    try {
      return await this.prisma.$transaction(async (tx) => {
        const needsCustomerLock =
          (freeLogisticsApplied && activePlan?.weeklyPickups != null && activePlan.weeklyPickups > 0) ||
          Boolean(promotion && (promotion.maxUsesPerCustomer != null || promotion.firstOrderOnly)) ||
          includedLb.gt(0);
        if (needsCustomerLock) {
          await this.wallet.lockCustomer(tx, customer.id);
        }
        if (freeLogisticsApplied && activePlan?.weeklyPickups != null && activePlan.weeklyPickups > 0) {
          const usedInTx = await tx.order.count({
            where: {
              customerId: customer.id,
              freeLogisticsApplied: true,
              status: { not: 'CANCELLED' },
              createdAt: { gte: weekStart },
            },
          });
          if (usedInTx >= activePlan.weeklyPickups) {
            throw new ConflictException(
              'Se agotaron tus envíos gratis semanales. Reintenta para recalcular.',
            );
          }
        }
        if (includedLb.gt(0)) {
          // Otro pedido simultáneo pudo usar la misma bolsa: se revisa con el cliente bloqueado.
          const available = await remainingIncludedLb(tx, customer.id, now);
          if (available.lt(includedLb)) {
            throw new ConflictException(
              'Cambió el peso incluido disponible de tu membresía. Reintenta para recalcular.',
            );
          }
        }
        if (promotion) {
          if (promotion.maxUses) {
            // Bloquea la promoción para que usos simultáneos no superen el máximo.
            await tx.$queryRaw`SELECT id FROM "Promotion" WHERE id = ${promotion.id}::uuid FOR UPDATE`;
            const used = await tx.order.count({
              where: { promotionId: promotion.id, status: { not: 'CANCELLED' } },
            });
            if (used >= promotion.maxUses)
              throw new UnprocessableEntityException('La promoción alcanzó su máximo de usos.');
          }
          if (promotion.firstOrderOnly) {
            const prior = await tx.order.count({
              where: { customerId: customer.id, status: { not: 'CANCELLED' } },
            });
            if (prior > 0)
              throw new UnprocessableEntityException(
                'Esta promoción aplica únicamente para tu primera orden.',
              );
          }
          if (promotion.maxUsesPerCustomer != null) {
            const usedByCustomer = await tx.order.count({
              where: {
                promotionId: promotion.id,
                customerId: customer.id,
                status: { not: 'CANCELLED' },
              },
            });
            if (usedByCustomer >= promotion.maxUsesPerCustomer)
              throw new UnprocessableEntityException(
                'Ya alcanzaste el límite de usos para esta promoción.',
              );
          }
        }
        const order = await tx.order.create({
          data: {
            customerId: customer.id,
            facilityId: facility.id,
            mode: dto.mode,
            status: 'PAYMENT_PENDING',
            priority: Boolean(activePlan?.priorityService),
            notes: dto.notes?.trim(),
            pricingModel: perWeight ? 'PER_WEIGHT' : 'FIXED',
            pricingStatus: perWeight ? 'PENDING_WEIGHT' : 'CALCULATED',
            paymentStatus: 'PENDING',
            paymentMethodKind: dto.paymentMethodKind,
            estimatedWeightLb: tier?.estimatedWeightLb ?? null,
            pricePerPound: pricePerPound ?? null,
            includedWeightLb: includedLb.gt(0) ? includedLb : null,
            weightTierId: tier?.id ?? null,
            itemsSubtotal: price.itemsSubtotal,
            extrasTotal: price.extrasTotal,
            discount: price.discount,
            membershipDiscount: price.membershipDiscount,
            logisticsFee: price.logisticsFee,
            freeLogisticsApplied,
            tax: price.tax,
            total: price.total,
            policyVersion: policy.version,
            promotionId: promotion?.id,
            items: {
              create: dto.items?.map((it, n) => ({
                garmentId: it.garmentId,
                serviceId: it.serviceId,
                quantity: it.quantity,
                unitPrice: lines[n].unitPrice,
                notes: it.notes?.trim(),
              })),
            },
            extras: { create: extras.map((e) => ({ extraId: e.id, price: e.price })) },
            events: {
              create: {
                status: 'PAYMENT_PENDING',
                title: 'Pedido creado',
                actorId: user.id,
                actorRole: user.role,
              },
            },
          },
        });

        await this.createLeg(tx, order.id, 'INBOUND', 'DRIVER', pickup.fullAddress, pickup.latitude, pickup.longitude, pickupSlot);
        await this.createLeg(tx, order.id, 'OUTBOUND', outbound.method, outbound.addressText, outbound.latitude, outbound.longitude, outbound.slot);

        const full = await this.loadOrder(order.id, tx);
        const body = JSON.parse(JSON.stringify(this.view(full))) as Prisma.InputJsonValue;
        if (scopedKey)
          await tx.idempotencyKey.create({
            data: {
              key: scopedKey,
              userId: user.id,
              endpoint: 'POST /orders',
              responseStatus: 201,
              responseBody: body,
            },
          });
        return body;
      });
    } catch (e) {
      // Dos peticiones simultáneas con la misma clave: gana una, la otra devuelve su respuesta.
      if (
        scopedKey &&
        e instanceof Prisma.PrismaClientKnownRequestError &&
        e.code === 'P2002'
      ) {
        const prev = await this.prisma.idempotencyKey.findUnique({ where: { key: scopedKey } });
        if (prev) return prev.responseBody;
      }
      throw e;
    }
  }

  // ------------------------------------------------------------------ Consulta

  async list(user: AuthUser, q: ListOrdersQuery) {
    const page = q.page ?? 1;
    const pageSize = Math.min(q.pageSize ?? 20, 100);
    const where: Prisma.OrderWhereInput = {
      ...(q.status ? { status: parseStatusFilter(q.status) } : {}),
      ...(await this.scopeFilter(user)),
    };
    const [total, rows] = await Promise.all([
      this.prisma.order.count({ where }),
      this.prisma.order.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip: (page - 1) * pageSize,
        take: pageSize,
        select: {
          id: true, number: true, status: true, mode: true, facilityId: true,
          paymentStatus: true, pricingStatus: true, total: true, version: true, createdAt: true,
          customer: {
            select: {
              id: true,
              user: { select: { name: true, email: true, phone: true } },
            },
          },
        },
      }),
    ]);
    return { page, pageSize, total, data: rows };
  }

  async get(user: AuthUser, id: string) {
    const order = await this.loadOrder(id);
    this.assertCanView(user, order);
    // Lo pagado y el saldo: la app muestra cuánto falta pagar (p. ej. tras un ajuste de precio).
    const [paid, policy] = await Promise.all([
      this.paidAmount(this.prisma, id),
      this.policies.requireActive(),
    ]);
    const due = D.max(new D(order.total).sub(paid), 0);
    const expiredLegs = ['CANCELLED', 'COMPLETED', 'DELIVERED'].includes(order.status)
      ? [] : expiredScheduledLegs(order.legs, policy.timezone);
    return {
      ...this.view(order), amountPaid: paid.toString(), amountDue: due.toString(),
      scheduling: {
        requiresReschedule: policy.requireRescheduleExpiredSlots && expiredLegs.length > 0,
        expiredLegs, timezone: policy.timezone, cutoffMinutes: policy.cutoffMinutes,
      },
    };
  }

  // ------------------------------------------------------------------ Transiciones

  async transition(user: AuthUser, id: string, dto: TransitionDto) {
    const order = await this.loadOrder(id);
    this.assertCanView(user, order);
    this.assertVersion(order, dto.expectedVersion);
    if (!TRANSITIONS.some((t) => t.to === dto.to))
      throw new BadRequestException('Estado destino desconocido.');
    const to = dto.to as OrderStatus;
    const t = findTransition(order.status, to, order.mode, order.pricingModel);
    if (!t)
      throw new ConflictException(`No se permite pasar de ${order.status} a ${to}.`);
    if (!t.roles.includes(user.role))
      throw new ForbiddenException('Tu rol no puede ejecutar esta transición.');
    if (t.gate !== 'NONE')
      throw new ConflictException(
        `Esta transición la realiza el módulo de ${GATE_OWNER[t.gate]}, no se fuerza manualmente.`,
      );
    if (user.role === 'DRIVER') this.assertAssignedDriver(user, order);

    const updated = await this.prisma.$transaction(async (tx) => {
      await this.applyTransition(tx, order, to, user, dto.note);
      return this.loadOrder(id, tx);
    });
    this.notifyOrderRealtimeStatus(updated);
    return this.view(updated);
  }

  async assign(user: AuthUser, id: string, dto: AssignDriverDto) {
    const order = await this.loadOrder(id);
    this.assertCanView(user, order);
    this.assertVersion(order, dto.expectedVersion);
    const expected: OrderStatus = dto.leg === 'INBOUND' ? 'CONFIRMED' : 'READY_FOR_DELIVERY';
    if (order.status !== expected)
      throw new ConflictException(`El tramo ${dto.leg} se asigna con el pedido en ${expected}.`);
    const leg = order.legs.find((l) => l.kind === dto.leg)!;
    if (leg.method !== 'DRIVER')
      throw new BadRequestException('Este tramo lo realiza el cliente, no requiere chofer.');
    if (!leg.slotId)
      throw new ConflictException('El tramo aún no tiene franja programada.');

    const driver = await this.prisma.driver.findUnique({
      where: { id: dto.driverId },
      include: { user: true },
    });
    if (!driver || driver.user.status === 'SUSPENDED')
      throw new NotFoundException('El chofer no existe o está suspendido.');
    if (driver.facilityId !== order.facilityId)
      throw new ConflictException('El chofer pertenece a otra sede.');

    const policy = await this.policies.requireActive();
    if (policy.enforceDriverLimit) {
      if (policy.driverLimit == null)
        throw new UnprocessableEntityException(
          'Falta configurar en la política: límite de servicios por chofer.',
        );
      const active = await this.prisma.fulfillmentLeg.count({
        where: { driverId: driver.id, status: { notIn: ['COMPLETED', 'CANCELLED'] } },
      });
      if (active >= policy.driverLimit)
        throw new ConflictException('El chofer alcanzó su límite de servicios activos.');
    }

    const assignedOrder = await this.prisma.$transaction(async (tx) => {
      await tx.fulfillmentLeg.update({ where: { id: leg.id }, data: { driverId: driver.id } });
      await this.applyTransition(
        tx,
        order,
        dto.leg === 'INBOUND' ? 'PICKUP_ASSIGNED' : 'DELIVERY_ASSIGNED',
        user,
        `Chofer asignado: ${driver.user.name}`,
      );
      await this.notifications.notifyUser(tx, driver.userId, {
        orderId: id,
        category: 'ORDER_ASSIGNED',
        title:
          dto.leg === 'INBOUND'
            ? 'Nueva recogida asignada'
            : 'Nueva entrega asignada',
        body: `Se te asignó el pedido #${order.number}.`,
        data: {
          type: 'ORDER_ASSIGNED',
          orderId: id,
          orderNumber: order.number,
          leg: dto.leg,
        },
        channelId: 'assignments',
      });
      await tx.auditLog.create({
        data: {
          actorId: user.id, actorRole: user.role, action: 'LEG_ASSIGNED',
          entity: 'Order', entityId: id, after: { leg: dto.leg, driverId: driver.id },
        },
      });
      return this.loadOrder(id, tx);
    });
    this.notifyOrderRealtimeStatus(assignedOrder);
    return this.view(assignedOrder);
  }

  async scheduleOutbound(user: AuthUser, id: string, dto: ScheduleOutboundDto) {
    const order = await this.loadOrder(id);
    this.assertCanView(user, order);
    if (user.role !== 'CLIENT') throw new ForbiddenException('Solo el cliente programa su entrega.');
    this.assertVersion(order, dto.expectedVersion);
    const leg = order.legs.find((l) => l.kind === 'OUTBOUND')!;
    if (leg.status !== 'PENDING' || leg.slotId)
      throw new ConflictException('La entrega ya está programada o no admite programación.');
    if (['CANCELLED', 'COMPLETED', 'DELIVERED'].includes(order.status))
      throw new ConflictException('El pedido ya no admite programar la entrega.');
    const policy = await this.policies.requireActive();
    const context = order.mode === 'HOME_HOME' ? 'DRIVER_DELIVERY' : 'FACILITY_PICKUP';
    const slot = await this.usableSlot(this.prisma, dto.slotId, context, order.facilityId, policy.timezone);
    const inbound = order.legs.find((l) => l.kind === 'INBOUND');
    if (inbound?.slot) this.assertDeliveryAfterPickup(inbound.slot, slot);

    let address: { fullAddress: string; latitude: Prisma.Decimal; longitude: Prisma.Decimal } | null = null;
    if (dto.addressId) {
      if (order.mode !== 'HOME_HOME')
        throw new BadRequestException('El retiro en sede no admite dirección de entrega.');
      const customer = await this.customers.customerOf(user);
      address = await this.ownedAddress(customer.id, dto.addressId);
      const facility = await this.prisma.facility.findUniqueOrThrow({
        where: { id: order.facilityId }, include: { zone: true },
      });
      this.assertCoverage(facility.zone.polygon, address);
    }

    const scheduled = await this.prisma.$transaction(async (tx) => {
      await this.slots.reserveCapacity(tx, slot.id);
      await tx.slotReservation.create({ data: { slotId: slot.id, legId: leg.id } });
      await tx.fulfillmentLeg.update({
        where: { id: leg.id },
        data: {
          slotId: slot.id,
          scheduledDate: slot.date,
          status: 'SCHEDULED',
          ...(address
            ? { addressText: address.fullAddress, latitude: address.latitude, longitude: address.longitude }
            : {}),
        },
      });
      await this.bump(tx, order, user, 'Entrega programada');
      return this.view(await this.loadOrder(id, tx));
    });
    // La web (Entregas) ve enseguida que la entrega ya tiene horario y puede asignarse.
    await this.notifyStatusChangedById(id);
    return scheduled;
  }

  async driverCandidates(
    user: AuthUser,
    id: string,
    requestedLeg?: 'INBOUND' | 'OUTBOUND',
  ) {
    const order = await this.loadOrder(id);
    this.assertCanView(user, order);

    const legKind: 'INBOUND' | 'OUTBOUND' =
      requestedLeg ??
      ([
        'READY_FOR_DELIVERY',
        'DELIVERY_ASSIGNED',
        'OUT_FOR_DELIVERY',
        'ARRIVED_FOR_DELIVERY',
      ].includes(order.status)
        ? 'OUTBOUND'
        : 'INBOUND');

    const targetLeg = order.legs.find((l) => l.kind === legKind) ?? order.legs[0];
    if (!targetLeg) {
      throw new NotFoundException('El pedido no tiene un tramo logístico válido.');
    }

    const [policy, facility, drivers] = await Promise.all([
      this.policies.requireActive().catch(() => null),
      this.prisma.facility.findUnique({
        where: { id: order.facilityId },
        select: { id: true, zoneId: true, latitude: true, longitude: true },
      }),
      this.prisma.driver.findMany({
        where:
          user.role === 'SUPERVISOR'
            ? { facilityId: user.facilityId ?? '00000000-0000-0000-0000-000000000000' }
            : { facilityId: order.facilityId },
        include: {
          user: { select: { name: true, phone: true } },
          zones: { select: { zoneId: true } },
          legs: {
            where: {
              status: { notIn: ['COMPLETED', 'CANCELLED'] },
            },
            orderBy: [{ scheduledDate: 'asc' }, { id: 'asc' }],
            select: {
              latitude: true,
              longitude: true,
            },
          },
        },
        orderBy: { createdAt: 'asc' },
      }),
    ]);

    if (!facility) {
      throw new NotFoundException('La sede del pedido no existe.');
    }

    const targetCoord = {
      lat: Number(targetLeg.latitude),
      lng: Number(targetLeg.longitude),
    };
    const facilityCoord = {
      lat: Number(facility.latitude),
      lng: Number(facility.longitude),
    };

    const result = evaluateDriverCandidates(
      drivers.map((d) => {
        const live = this.trackingGateway?.getLatestDriverLocation(d.id);
        return {
          driverId: d.id,
          name: d.user.name,
          phone: d.user.phone,
          vehicle: d.vehicle,
          plate: d.plate,
          status: d.status,
          facilityId: d.facilityId,
          authorizedZoneIds: d.zones.map((z) => z.zoneId),
          lat: live?.lat ?? (d.latitude !== null ? Number(d.latitude) : null),
          lng: live?.lng ?? (d.longitude !== null ? Number(d.longitude) : null),
          locationAtMs: live
            ? live.timestamp
            : d.locationAt
              ? d.locationAt.getTime()
              : null,
          activeStops: d.legs.map((l) => ({
            lat: Number(l.latitude),
            lng: Number(l.longitude),
          })),
          activeLegsCount: d.legs.length,
        };
      }),
      {
        facilityId: order.facilityId,
        zoneId: facility.zoneId,
        target: targetCoord,
        facilityCoord,
        enforceDriverLimit: Boolean(policy?.enforceDriverLimit),
        driverLimit: policy?.driverLimit ?? null,
      },
    );

    // Refinar ETA/distancia real con Mapbox Directions (cacheado 5 min) para los top 3 con GPS fresco.
    if (this.directions) {
      const topFresh = result.candidates.filter((c) => c.gpsFresh).slice(0, 3);
      await Promise.all(
        topFresh.map(async (cand) => {
          const row = drivers.find((d) => d.id === cand.driverId);
          if (!row) return;
          const live = this.trackingGateway?.getLatestDriverLocation(row.id);
          const lat = live?.lat ?? (row.latitude !== null ? Number(row.latitude) : null);
          const lng = live?.lng ?? (row.longitude !== null ? Number(row.longitude) : null);
          if (lat === null || lng === null) return;
          try {
            const route = await this.directions!.getRouteWithGeometry(
              { latitude: lat, longitude: lng },
              { latitude: targetCoord.lat, longitude: targetCoord.lng },
              { originBearing: live?.heading },
            );
            if (route) {
              cand.distanceMeters = Math.round(route.distanceMeters);
              cand.etaSeconds = Math.round(route.durationSeconds);
            }
          } catch {
            // Conserva estimación Haversine si Mapbox falla.
          }
        }),
      );
    }

    return {
      orderId: order.id,
      leg: legKind,
      facilityId: order.facilityId,
      zoneId: facility.zoneId,
      candidates: result.candidates,
      excluded: result.excluded,
    };
  }

  async cancel(user: AuthUser, id: string, dto: CancelOrderDto) {
    const order = await this.loadOrder(id);
    this.assertCanView(user, order);
    this.assertVersion(order, dto.expectedVersion);
    const isClient = user.role === 'CLIENT';
    if (user.role === 'DRIVER') throw new ForbiddenException('Un chofer no cancela pedidos.');
    const allowed = isClient ? CLIENT_CANCELLABLE : STAFF_CANCELLABLE;
    // Retenido por recogida fallida: la ropa nunca salió del cliente, la sede puede cancelarlo.
    const failedPickupHold =
      !isClient &&
      order.status === 'INCIDENT' &&
      !!(await this.prisma.incident.findFirst({
        where: { orderId: id, type: 'FAILED_PICKUP', status: { in: ['OPEN', 'IN_REVIEW'] } },
      }));
    if (!allowed.includes(order.status) && !failedPickupHold)
      throw new ConflictException(`Un pedido en ${order.status} ya no puede cancelarse.`);

    // Cancelación tardía del cliente: pasado el corte de la franja de recogida se genera cargo.
    let lateFee: Prisma.Decimal | null = null;
    if (isClient) {
      const policy = await this.policies.requireActive();
      const cutoff = await this.policies.requireParam('cutoffMinutes', policy);
      const inbound = order.legs.find((l) => l.kind === 'INBOUND')!;
      if (inbound.slot && this.isPastCutoff(inbound.slot, cutoff, policy)) {
        const fee = new D(await this.policies.requireParam('lateCancellationFee', policy));
        if (fee.gt(0)) lateFee = fee;
      }
    }

    const cancelledOrder = await this.prisma.$transaction(async (tx) => {
      const { count } = await tx.order.updateMany({
        where: { id, version: order.version, status: order.status },
        data: { status: 'CANCELLED', cancelledAt: new Date(), version: { increment: 1 } },
      });
      if (!count) throw new ConflictException('El pedido cambió; recárgalo e intenta de nuevo.');
      // Lo pagado se devuelve a la billetera (el cargo por cancelación tardía es aparte).
      await this.wallet.lockCustomer(tx, order.customerId);
      const paid = await this.paidAmount(tx, id);
      if (paid.gt(0)) {
        await this.wallet.post(tx, {
          customerId: order.customerId,
          orderId: id,
          type: 'REFUND',
          amount: paid,
          reference: `ORDER:${order.number}:REFUND`,
          description: 'Reembolso por cancelación',
          idempotencyKey: `order-refund:${id}`,
        });
        await tx.order.update({ where: { id }, data: { paymentStatus: 'REFUNDED' } });
      }
      const reservations = await tx.slotReservation.findMany({
        where: { leg: { orderId: id }, active: true },
      });
      for (const r of reservations) {
        await this.slots.releaseCapacity(tx, r.slotId);
        await this.slotReservationRelease(tx, r.id);
      }
      await tx.fulfillmentLeg.updateMany({ where: { orderId: id }, data: { status: 'CANCELLED' } });
      if (failedPickupHold)
        await tx.incident.updateMany({
          where: { orderId: id, status: { in: ['OPEN', 'IN_REVIEW'] } },
          data: { status: 'CLOSED', resolution: `Solicitud cancelada: ${dto.reason}` },
        });
      if (lateFee)
        await tx.customerCharge.create({
          data: {
            customerId: order.customerId,
            orderId: id,
            type: 'LATE_CANCELLATION',
            amount: lateFee,
            reason: 'Cancelación posterior al corte de la franja de recogida.',
          },
        });
      await tx.orderEvent.create({
        data: {
          orderId: id, status: 'CANCELLED', title: 'Pedido cancelado',
          description: dto.reason, actorId: user.id, actorRole: user.role,
        },
      });
      if (!isClient)
        await this.notifications.orderStatus(tx, order, 'CANCELLED');
      return this.loadOrder(id, tx);
    });
    this.notifyOrderRealtimeStatus(cancelledOrder);
    return this.view(cancelledOrder);
  }

  // ------------------------------------------------------------------ Recogida fallida

  // El chofer está en el domicilio pero no puede recoger (cliente ausente, no responde...).
  // La solicitud queda retenida (INCIDENT) para que la sede decida si la reprograma o la cancela;
  // se libera la franja y al chofer, y se aplica el cargo de la política.
  async failedPickup(user: AuthUser, id: string, dto: FailedPickupDto) {
    const order = await this.loadOrder(id);
    this.assertCanView(user, order);
    const inbound = order.legs.find((l) => l.kind === 'INBOUND')!;
    if (user.role !== 'DRIVER' || inbound.driver?.userId !== user.id)
      throw new ForbiddenException('El pedido no está asignado a ti.');
    this.assertVersion(order, dto.expectedVersion);
    if (order.status !== 'ARRIVED_FOR_PICKUP')
      throw new ConflictException(
        'La recogida fallida se reporta en el domicilio, después de marcar la llegada.',
      );
    const reason = dto.reason.trim();
    if (!reason) throw new BadRequestException('Indica el motivo de la recogida fallida.');
    const policy = await this.policies.requireActive();
    const fee = new D(await this.policies.requireParam('failedPickupFee', policy));

    const failedOrder = await this.prisma.$transaction(async (tx) => {
      const { count } = await tx.order.updateMany({
        where: { id, version: order.version, status: order.status },
        data: { status: 'INCIDENT', version: { increment: 1 } },
      });
      if (!count) throw new ConflictException('El pedido cambió; recárgalo e intenta de nuevo.');
      const reservations = await tx.slotReservation.findMany({
        where: { legId: inbound.id, active: true },
      });
      for (const r of reservations) {
        await this.slots.releaseCapacity(tx, r.slotId);
        await this.slotReservationRelease(tx, r.id);
      }
      // El tramo queda sin franja ni chofer: se programa de nuevo si la sede reprograma.
      await tx.fulfillmentLeg.update({
        where: { id: inbound.id },
        data: { status: 'PENDING', driverId: null, slotId: null, scheduledDate: null, startedAt: null },
      });
      const driver = await tx.driver.findUnique({ where: { userId: user.id } });
      await tx.incident.create({
        data: {
          orderId: id,
          driverId: driver?.id,
          type: 'FAILED_PICKUP',
          severity: 'MEDIUM',
          description: reason,
          // Al resolverse, la solicitud vuelve a Confirmada para asignar una nueva recogida.
          previousStatus: 'CONFIRMED',
          createdById: user.id,
        },
      });
      if (fee.gt(0))
        await tx.customerCharge.create({
          data: {
            customerId: order.customerId,
            orderId: id,
            type: 'FAILED_PICKUP',
            amount: fee,
            reason: `Recogida fallida: ${reason}`,
          },
        });
      await tx.orderEvent.create({
        data: {
          orderId: id, status: 'INCIDENT', title: 'Recogida fallida',
          description: reason, actorId: user.id, actorRole: user.role,
        },
      });
      await this.notifications.notify(tx, order.customerId, {
        orderId: id,
        category: 'INCIDENT',
        title: 'No pudimos recoger tu ropa',
        body: fee.gt(0)
          ? `El chofer no pudo completar la recogida (${reason}). Se aplicó un cargo de $${fee.toFixed(2)}. La sede te contactará para reprogramarla.`
          : `El chofer no pudo completar la recogida (${reason}). La sede te contactará para reprogramarla.`,
      });
      await tx.auditLog.create({
        data: {
          actorId: user.id, actorRole: user.role, action: 'FAILED_PICKUP',
          entity: 'Order', entityId: id, reason,
        },
      });
      return this.loadOrder(id, tx);
    });
    this.notifyOrderRealtimeStatus(failedOrder);
    return this.view(failedOrder);
  }

  // La sede programa una nueva franja de recogida. Si la entrega ya programada quedaría antes
  // que la nueva recogida, se libera para reprogramarla.
  async scheduleInbound(user: AuthUser, id: string, dto: ScheduleInboundDto) {
    const order = await this.loadOrder(id);
    this.assertCanView(user, order);
    if (user.role !== 'ADMIN' && user.role !== 'SUPERVISOR')
      throw new ForbiddenException('Solo la sede reprograma la recogida.');
    this.assertVersion(order, dto.expectedVersion);
    if (order.status !== 'INCIDENT' && order.status !== 'CONFIRMED')
      throw new ConflictException(
        'La recogida se reprograma con el pedido retenido o confirmado.',
      );
    const inbound = order.legs.find((l) => l.kind === 'INBOUND')!;
    if (inbound.slotId)
      throw new ConflictException('La recogida ya tiene una franja programada.');
    const policy = await this.policies.requireActive();
    const slot = await this.usableSlot(this.prisma, dto.slotId, 'DRIVER_PICKUP', order.facilityId, policy.timezone);
    const outbound = order.legs.find((l) => l.kind === 'OUTBOUND');
    const deliveryTooEarly =
      !!outbound?.slot &&
      `${ymd(outbound.slot.date)} ${outbound.slot.startTime}` < `${ymd(slot.date)} ${slot.endTime}`;

    const rescheduled = await this.prisma.$transaction(async (tx) => {
      const { count } = await tx.order.updateMany({
        where: { id, version: order.version, status: order.status },
        data: { version: { increment: 1 } },
      });
      if (!count) throw new ConflictException('El pedido cambió; recárgalo e intenta de nuevo.');
      await this.slots.reserveCapacity(tx, slot.id);
      await tx.slotReservation.create({ data: { slotId: slot.id, legId: inbound.id } });
      await tx.fulfillmentLeg.update({
        where: { id: inbound.id },
        data: { slotId: slot.id, scheduledDate: slot.date, status: 'SCHEDULED' },
      });
      if (deliveryTooEarly && outbound && !(policy.requireRescheduleExpiredSlots
        && outbound.slot && slotHasEnded(outbound.slot, policy.timezone))) {
        const reservations = await tx.slotReservation.findMany({
          where: { legId: outbound.id, active: true },
        });
        for (const r of reservations) {
          await this.slots.releaseCapacity(tx, r.slotId);
          await this.slotReservationRelease(tx, r.id);
        }
        await tx.fulfillmentLeg.update({
          where: { id: outbound.id },
          data: { slotId: null, scheduledDate: null, status: 'PENDING' },
        });
      }
      const when = `${ymd(slot.date)} ${slot.startTime}-${slot.endTime}`;
      await tx.orderEvent.create({
        data: {
          orderId: id, status: order.status, title: 'Recogida reprogramada',
          description: deliveryTooEarly
            ? `Nueva recogida: ${when}. La entrega debe programarse de nuevo.`
            : `Nueva recogida: ${when}.`,
          actorId: user.id, actorRole: user.role,
        },
      });
      await this.notifications.notify(tx, order.customerId, {
        orderId: id,
        category: 'ORDER_STATUS',
        title: 'Recogida reprogramada',
        body: deliveryTooEarly
            ? `Programamos una nueva recogida para el ${when}. La sede coordinará el nuevo horario de entrega.`
          : `Programamos una nueva recogida para el ${when}.`,
      });
      await tx.auditLog.create({
        data: {
          actorId: user.id, actorRole: user.role, action: 'INBOUND_RESCHEDULED',
          entity: 'Order', entityId: id, reason: when,
        },
      });
      return this.view(await this.loadOrder(id, tx));
    });
    // El cliente (app) y las colas de la web ven la nueva recogida sin recargar.
    await this.notifyStatusChangedById(id);
    return rescheduled;
  }

  /**
   * El cliente cambia la franja (y si quiere la dirección) de la recogida o de la entrega.
   * Solo antes de que el tramo inicie y fuera del corte de la política. Si el tramo ya tenía
   * chofer y cambia el horario, el chofer se libera y la sede vuelve a asignar.
   */
  async reschedule(user: AuthUser, id: string, dto: RescheduleOrderDto) {
    const order = await this.loadOrder(id);
    this.assertCanView(user, order);
    if (!['CLIENT', 'ADMIN', 'SUPERVISOR'].includes(user.role))
      throw new ForbiddenException('Tu rol no puede reprogramar el pedido.');
    this.assertVersion(order, dto.expectedVersion);

    const isInbound = dto.leg === 'INBOUND';
    const leg = order.legs.find((l) => l.kind === dto.leg)!;
    const inbound = order.legs.find((l) => l.kind === 'INBOUND')!;
    const outbound = order.legs.find((l) => l.kind === 'OUTBOUND');
    const closedForOutbound: OrderStatus[] = [
      'OUT_FOR_DELIVERY', 'ARRIVED_FOR_DELIVERY', 'DELIVERED', 'COMPLETED', 'CANCELLED', 'INCIDENT',
    ];
    const open = isInbound
      ? (['PAYMENT_PENDING', 'CONFIRMED', 'PICKUP_ASSIGNED'] as OrderStatus[]).includes(order.status)
      : !closedForOutbound.includes(order.status);
    if (!open || !['PENDING', 'SCHEDULED'].includes(leg.status))
      throw new ConflictException(
        isInbound
          ? 'La recogida ya inició o el pedido ya no admite reprogramarla.'
          : 'La entrega ya inició o el pedido ya no admite reprogramarla.',
      );

    const policy = await this.policies.requireActive();
    const cutoff = await this.policies.requireParam('cutoffMinutes', policy);
    const expired = !!leg.slot && slotHasEnded(leg.slot, policy.timezone);
    if (user.role === 'CLIENT') {
      if (isInbound || !([
        'AT_FACILITY', 'WEIGHING', 'INSPECTION', 'PRICING_PENDING',
        'CUSTOMER_APPROVAL_PENDING', 'IN_PROCESS', 'QUALITY_CONTROL',
        'READY_FOR_DELIVERY', 'READY_FOR_PICKUP', 'DELIVERY_ASSIGNED',
      ] as OrderStatus[]).includes(order.status))
        throw new ForbiddenException('Solo puedes reprogramar la salida mientras tu pedido está en planta.');
      if (expired)
        throw new ForbiddenException('La franja ya venció. Administración o supervisión debe reprogramarla desde la sede.');
    }
    const missingOutbound = !isInbound && !leg.slotId && !leg.slot && ([
      'AT_FACILITY', 'WEIGHING', 'INSPECTION', 'PRICING_PENDING',
      'CUSTOMER_APPROVAL_PENDING', 'IN_PROCESS', 'QUALITY_CONTROL',
      'READY_FOR_DELIVERY', 'READY_FOR_PICKUP', 'DELIVERY_ASSIGNED',
    ] as OrderStatus[]).includes(order.status);
    if (user.role !== 'CLIENT' && !expired && !missingOutbound)
      throw new ForbiddenException('La sede solo puede sustituir una franja vencida o programar una salida sin horario mientras el pedido está en planta.');
    if (user.role !== 'CLIENT' && dto.addressId)
      throw new BadRequestException('Esta acción conserva la dirección del cliente.');
    if (expired && dto.slotId === leg.slotId)
      throw new UnprocessableEntityException('Elige una nueva franja: el horario actual ya terminó.');
    if (leg.slot && !expired && this.isPastCutoff(leg.slot, cutoff, policy))
      throw new UnprocessableEntityException(
        `Faltan menos de ${cutoff} minutos para la franja actual; ya no puede reprogramarse.`,
      );

    const context: TimeSlot['context'] = isInbound
      ? 'DRIVER_PICKUP'
      : order.mode === 'HOME_HOME' ? 'DRIVER_DELIVERY' : 'FACILITY_PICKUP';
    const slotChanged = dto.slotId !== leg.slotId;
    const slot = slotChanged
      ? await this.usableSlot(this.prisma, dto.slotId, context, order.facilityId, policy.timezone)
      : leg.slot!;
    if (slotChanged && this.isPastCutoff(slot, cutoff, policy))
      throw new UnprocessableEntityException(
        `La nueva franja debe empezar con al menos ${cutoff} minutos de anticipación.`,
      );
    if (!isInbound && inbound.slot) this.assertDeliveryAfterPickup(inbound.slot, slot);

    let address: { fullAddress: string; latitude: Prisma.Decimal; longitude: Prisma.Decimal } | null = null;
    if (dto.addressId) {
      if (!isInbound && order.mode !== 'HOME_HOME')
        throw new BadRequestException('El retiro en sede no admite dirección de entrega.');
      const customer = await this.customers.customerOf(user);
      address = await this.ownedAddress(customer.id, dto.addressId);
      const facility = await this.prisma.facility.findUniqueOrThrow({
        where: { id: order.facilityId }, include: { zone: true },
      });
      this.assertCoverage(facility.zone.polygon, address);
    }
    const addressChanged = !!address && address.fullAddress !== leg.addressText;
    if (!slotChanged && !addressChanged)
      throw new BadRequestException('Elige un horario o una dirección distintos a los actuales.');

    // Una nueva recogida que termina después de la entrega programada obliga a reprogramar la entrega.
    const deliveryTooEarly =
      isInbound && slotChanged && !!outbound?.slot &&
      `${ymd(outbound.slot.date)} ${outbound.slot.startTime}` < `${ymd(slot.date)} ${slot.endTime}`;
    // El chofer se eligió para el horario anterior: con otro horario la sede vuelve a asignar.
    const unassign =
      slotChanged && !!leg.driverId &&
      (order.status === 'PICKUP_ASSIGNED' || order.status === 'DELIVERY_ASSIGNED');
    const releasedDriverUserIds = unassign && leg.driver?.userId ? [leg.driver.userId] : [];
    const nextStatus: OrderStatus = unassign
      ? isInbound ? 'CONFIRMED' : 'READY_FOR_DELIVERY'
      : order.status;

    const updated = await this.prisma.$transaction(async (tx) => {
      const { count } = await tx.order.updateMany({
        where: { id, version: order.version, status: order.status },
        data: { status: nextStatus, version: { increment: 1 } },
      });
      if (!count) throw new ConflictException('El pedido cambió; recárgalo e intenta de nuevo.');

      const releaseLeg = async (legId: string) => {
        const reservations = await tx.slotReservation.findMany({ where: { legId, active: true } });
        for (const r of reservations) {
          await this.slots.releaseCapacity(tx, r.slotId);
          await this.slotReservationRelease(tx, r.id);
        }
      };
      if (slotChanged) {
        await releaseLeg(leg.id);
        await this.slots.reserveCapacity(tx, slot.id);
        await tx.slotReservation.create({ data: { slotId: slot.id, legId: leg.id } });
      }
      await tx.fulfillmentLeg.update({
        where: { id: leg.id },
        data: {
          slotId: slot.id,
          scheduledDate: slot.date,
          status: 'SCHEDULED',
          ...(unassign ? { driverId: null } : {}),
          ...(address
            ? { addressText: address.fullAddress, latitude: address.latitude, longitude: address.longitude }
            : {}),
        },
      });
      // Mantener la entrega vencida hasta sustituirla evita perder la obligación de reprogramar
      // al cambiar primero la recogida. Su reserva se libera al elegir la nueva entrega.
      if (deliveryTooEarly && outbound && !(policy.requireRescheduleExpiredSlots
        && outbound.slot && slotHasEnded(outbound.slot, policy.timezone))) {
        await releaseLeg(outbound.id);
        await tx.fulfillmentLeg.update({
          where: { id: outbound.id },
          data: { slotId: null, scheduledDate: null, status: 'PENDING' },
        });
      }

      const when = `${ymd(slot.date)} ${slot.startTime}-${slot.endTime}`;
      const details = [
        slotChanged ? `Nueva franja: ${when}.` : null,
        addressChanged && address ? `Nueva dirección: ${address.fullAddress}.` : null,
        deliveryTooEarly ? 'La entrega debe programarse de nuevo.' : null,
        unassign ? 'El chofer asignado se liberó; la sede asignará uno para el nuevo horario.' : null,
      ].filter(Boolean).join(' ');
      await tx.orderEvent.create({
        data: {
          orderId: id, status: nextStatus,
          title: isInbound ? 'Recogida reprogramada' : 'Entrega reprogramada',
          description: details, actorId: user.id, actorRole: user.role,
        },
      });
      await tx.auditLog.create({
        data: {
          actorId: user.id, actorRole: user.role,
          action: isInbound ? 'INBOUND_RESCHEDULED' : 'OUTBOUND_RESCHEDULED',
          entity: 'Order', entityId: id, reason: details,
          before: { status: order.status, slotId: leg.slotId, driverId: leg.driverId },
          after: { status: nextStatus, slotId: slot.id, driverId: unassign ? null : leg.driverId },
        },
      });
      if (user.role !== 'CLIENT') {
        await this.notifications.notify(tx, order.customerId, {
          orderId: id, category: 'ORDER_STATUS',
          title: isInbound ? 'Recogida reprogramada' : 'Entrega reprogramada',
          body: `La sede actualizó el horario. ${details}`,
          data: { type: 'ORDER_RESCHEDULED', orderId: id, leg: dto.leg, slotId: slot.id },
        });
      }
      return this.loadOrder(id, tx);
    });
    // Avisa también al chofer liberado: ya no figura en el pedido, pero debe quitarlo de su lista.
    this.notifyOrderRealtimeStatus(updated, releasedDriverUserIds);
    return this.view(updated);
  }

  private async slotReservationRelease(tx: Tx, id: string) {
    await tx.slotReservation.update({
      where: { id },
      data: { active: false, releasedAt: new Date() },
    });
  }

  // ------------------------------------------------------------------ Pago y cierre

  // Pagado = -(suma de pagos y reembolsos del propio pedido); los cargos van aparte.
  async paidAmount(db: Pick<PrismaService, 'ledgerEntry'> | Tx, orderId: string) {
    const { _sum } = await db.ledgerEntry.aggregate({
      where: { orderId, chargeId: null, type: { in: ['DEBIT', 'REFUND'] } },
      _sum: { amount: true },
    });
    return new D(_sum.amount ?? 0).neg();
  }

  // Salda con la billetera lo que falte por pagar. Sirve para el pago inicial (y confirma el
  // pedido) y para diferencias posteriores por ajustes de precio.
  async pay(user: AuthUser, id: string, dto: { expectedVersion: number }) {
    const order = await this.loadOrder(id);
    this.assertCanView(user, order);
    if (user.role !== 'CLIENT') throw new ForbiddenException('Solo el cliente paga su pedido.');
    this.assertVersion(order, dto.expectedVersion);
    if (['CANCELLED', 'COMPLETED'].includes(order.status))
      throw new ConflictException('El pedido ya no admite pagos.');

    const paidOrder = await this.prisma.$transaction(async (tx) => {
      await this.wallet.lockCustomer(tx, order.customerId);
      const current = await this.loadOrder(id, tx);
      this.assertVersion(current, dto.expectedVersion);
      if (['CANCELLED', 'COMPLETED'].includes(current.status))
        throw new ConflictException('El pedido ya no admite pagos.');
      const pendingProof = await tx.transferProof.findFirst({
        where: { orderId: id, status: 'PENDING_REVIEW' }, select: { id: true },
      });
      if (pendingProof)
        throw new ConflictException('Tu comprobante de transferencia está en verificación. Espera la revisión de la sede antes de pagar con billetera.');
      const outstanding = new D(current.total).sub(await this.paidAmount(tx, id));
      if (outstanding.lte(0)) throw new ConflictException('El pedido no tiene saldo pendiente.');
      if ((await this.wallet.balance(tx, current.customerId)).lt(outstanding))
        throw new ConflictException('Saldo insuficiente en la billetera.');
      await this.wallet.post(tx, {
        customerId: current.customerId,
        orderId: id,
        type: 'DEBIT',
        amount: outstanding.neg(),
        reference: `ORDER:${current.number}`,
        description: 'Pago del pedido',
        idempotencyKey: `order-payment:${id}:v${current.version}`,
      });
      if (current.status === 'PAYMENT_PENDING') {
        await this.applyTransition(tx, current, 'CONFIRMED', user, 'Pago recibido');
        await tx.order.update({
          where: { id },
          data: { paymentStatus: 'PAID', paymentMethodKind: 'WALLET' },
        });
      } else {
        await this.bump(tx, current, user, 'Pago de diferencia recibido');
        await tx.order.update({ where: { id }, data: { paymentStatus: 'PAID' } });
      }
      return this.loadOrder(id, tx);
    });
    if (paidOrder.status !== order.status) this.notifyOrderRealtimeStatus(paidOrder);
    return this.get(user, id);
  }

  // Confirmación manual del personal (transferencia o pago fuera de la app). El dinero externo
  // se asienta como abono y pago del pedido en el mismo acto: el saldo de la billetera no cambia
  // y el pedido queda pagado para el cierre y para un eventual reembolso.
  async confirmPayment(user: AuthUser, id: string, dto: { expectedVersion: number; note?: string }) {
    const order = await this.loadOrder(id);
    this.assertCanView(user, order);
    if (user.role !== 'ADMIN' && user.role !== 'SUPERVISOR')
      throw new ForbiddenException('Solo el personal confirma pagos manuales.');
    this.assertVersion(order, dto.expectedVersion);
    // Una confirmación con comprobante debe revisar la evidencia y registrar el pago juntos.
    const pendingProofs = await this.prisma.transferProof.findMany({
      where: { orderId: id, status: 'PENDING_REVIEW' },
      select: { id: true },
      take: 2,
    });
    if (pendingProofs.length > 1) {
      throw new ConflictException('Hay varios comprobantes pendientes. Selecciona el comprobante correcto en Verificación de transferencias.');
    }
    if (pendingProofs.length === 1) {
      return this.reviewTransferProof(user, id, pendingProofs[0].id, {
        expectedVersion: dto.expectedVersion,
        decision: 'APPROVE',
        note: dto.note,
      });
    }
    // Pago inicial pendiente, o diferencia por un precio final mayor (pago por transferencia).
    const difference = order.status !== 'PAYMENT_PENDING';
    if (difference && (order.paymentStatus !== 'PENDING' || ['CANCELLED', 'COMPLETED'].includes(order.status)))
      throw new ConflictException('El pedido no tiene un pago pendiente por confirmar.');

    const note = dto.note?.trim() || 'Pago confirmado por administración';
    const confirmedOrder = await this.prisma.$transaction(async (tx) => {
      await this.wallet.lockCustomer(tx, order.customerId);
      const outstanding = new D(order.total).sub(await this.paidAmount(tx, id));
      if (difference && outstanding.lte(0))
        throw new ConflictException('El pedido no tiene saldo pendiente.');
      if (outstanding.gt(0)) {
        await this.wallet.post(tx, {
          customerId: order.customerId,
          orderId: id,
          type: 'CREDIT',
          amount: outstanding,
          reference: `ORDER:${order.number}:MANUAL_PAYMENT`,
          description: note,
          // Por versión: el pago inicial y una diferencia posterior son abonos distintos.
          idempotencyKey: `order-manual-credit:${id}:v${order.version}`,
        });
        await this.wallet.post(tx, {
          customerId: order.customerId,
          orderId: id,
          type: 'DEBIT',
          amount: outstanding.neg(),
          reference: `ORDER:${order.number}`,
          description: 'Pago del pedido (confirmación manual)',
          idempotencyKey: `order-payment:${id}:v${order.version}`,
        });
      }
      if (difference) await this.bump(tx, order, user, `Pago de diferencia confirmado: ${note}`);
      else await this.applyTransition(tx, order, 'CONFIRMED', user, note);
      await tx.order.update({
        where: { id },
        data: { paymentStatus: 'PAID', paymentMethodKind: 'TRANSFER' },
      });
      await tx.auditLog.create({
        data: {
          actorId: user.id, actorRole: user.role, action: 'ORDER_PAYMENT_CONFIRMED',
          entity: 'Order', entityId: id, reason: note,
          after: { amount: outstanding.toString() },
        },
      });
      return this.loadOrder(id, tx);
    });
    if (confirmedOrder.status !== order.status) this.notifyOrderRealtimeStatus(confirmedOrder);
    return this.get(user, id);
  }

  // ---- Comprobantes de transferencia

  async uploadTransferProof(
    user: AuthUser,
    id: string,
    file?: { buffer: Buffer },
    referenceNumber?: string,
  ) {
    if (!file?.buffer?.length) {
      throw new BadRequestException('Adjunta la imagen del comprobante de transferencia.');
    }
    if (file.buffer.length > MAX_TRANSFER_PROOF_BYTES) {
      throw new BadRequestException('El comprobante supera el tamaño máximo de 6 MB.');
    }
    const mimeType = detectImageMime(file.buffer);
    if (!mimeType) {
      throw new BadRequestException('Formato de imagen no válido. Usa JPEG, PNG o WebP.');
    }

    const order = await this.loadOrder(id);
    this.assertCanView(user, order);
    if (user.role !== 'CLIENT') {
      throw new ForbiddenException('Solo el cliente puede subir su comprobante.');
    }
    if (['CANCELLED', 'COMPLETED'].includes(order.status)) {
      throw new ConflictException('El pedido ya no admite comprobantes de pago.');
    }

    const ref = referenceNumber?.trim() || null;
    const created = await this.prisma.$transaction(async (tx) => {
      await this.wallet.lockCustomer(tx, order.customerId);
      const current = await this.loadOrder(id, tx);
      if (['CANCELLED', 'COMPLETED'].includes(current.status))
        throw new ConflictException('El pedido ya no admite comprobantes de pago.');
      const outstanding = new D(current.total).sub(await this.paidAmount(tx, id));
      if (outstanding.lte(0)) {
        throw new ConflictException('El pedido no tiene saldo pendiente por pagar.');
      }

      const proof = await tx.transferProof.create({
        data: {
          orderId: id,
          customerId: current.customerId,
          amount: outstanding,
          referenceNumber: ref,
          status: 'PENDING_REVIEW',
          data: new Uint8Array(file.buffer),
          mimeType,
          sizeBytes: file.buffer.length,
        },
        select: TRANSFER_PROOF_SELECT,
      });

      if (current.paymentMethodKind !== 'TRANSFER') {
        await tx.order.update({
          where: { id },
          data: { paymentMethodKind: 'TRANSFER' },
        });
      }

      await tx.orderEvent.create({
        data: {
          orderId: id,
          status: current.status,
          title: 'Comprobante de transferencia enviado',
          description: ref
            ? `Monto $${outstanding.toFixed(2)} · Ref. ${ref}`
            : `Monto $${outstanding.toFixed(2)}`,
          actorId: user.id,
          actorRole: user.role,
        },
      });

      const staffUsers = await tx.user.findMany({
        where: {
          status: 'ACTIVE',
          OR: [
            { role: 'ADMIN' },
            { role: 'SUPERVISOR', facilityId: current.facilityId },
          ],
        },
        select: { id: true },
      });
      for (const staff of staffUsers) {
        await this.notifications.notifyUser(tx, staff.id, {
          orderId: id,
          category: 'PAYMENT',
          title: `Comprobante de transferencia · Pedido #${current.number}`,
          body: `${current.customer.user.name} subió un comprobante por $${outstanding.toFixed(2)}.`,
          data: { type: 'TRANSFER_PROOF', orderId: id, proofId: proof.id },
        });
      }

      return proof;
    });

    await this.notifyStatusChangedById(id);
    return created;
  }

  async listTransferProofs(user: AuthUser, q: ListTransferProofsQuery) {
    if (user.role !== 'ADMIN' && user.role !== 'SUPERVISOR') {
      throw new ForbiddenException('Solo el personal revisa comprobantes.');
    }
    const where: Prisma.TransferProofWhereInput = {
      ...(q.status ? { status: q.status } : {}),
      ...(user.role === 'SUPERVISOR'
        ? { order: { facilityId: user.facilityId ?? '00000000-0000-0000-0000-000000000000' } }
        : {}),
    };
    return this.prisma.transferProof.findMany({
      where,
      select: {
        ...TRANSFER_PROOF_SELECT,
        order: {
          select: {
            id: true,
            number: true,
            status: true,
            version: true,
            total: true,
            paymentStatus: true,
            facilityId: true,
            facility: { select: { id: true, name: true } },
            customer: {
              select: {
                id: true,
                user: { select: { name: true, email: true, phone: true } },
              },
            },
          },
        },
      },
      orderBy: [{ createdAt: 'desc' }],
      take: 200,
    });
  }

  async listOrderTransferProofs(user: AuthUser, id: string) {
    await this.forUser(user, id);
    return this.prisma.transferProof.findMany({
      where: { orderId: id },
      select: TRANSFER_PROOF_SELECT,
      orderBy: [{ createdAt: 'desc' }],
    });
  }

  async getTransferProofImage(user: AuthUser, id: string, proofId: string) {
    await this.forUser(user, id);
    const proof = await this.prisma.transferProof.findFirst({
      where: { id: proofId, orderId: id },
      select: { data: true, mimeType: true },
    });
    if (!proof) throw new NotFoundException('El comprobante no existe.');
    return { data: Buffer.from(proof.data), mimeType: proof.mimeType };
  }

  async reviewTransferProof(
    user: AuthUser,
    id: string,
    proofId: string,
    dto: ReviewTransferProofDto,
  ) {
    const order = await this.loadOrder(id);
    this.assertCanView(user, order);
    if (user.role !== 'ADMIN' && user.role !== 'SUPERVISOR') {
      throw new ForbiddenException('Solo el personal verifica comprobantes.');
    }
    this.assertVersion(order, dto.expectedVersion);

    const proof = await this.prisma.transferProof.findFirst({
      where: { id: proofId, orderId: id },
      select: TRANSFER_PROOF_SELECT,
    });
    if (!proof) throw new NotFoundException('El comprobante no existe.');
    if (proof.status !== 'PENDING_REVIEW') {
      throw new ConflictException('Este comprobante ya fue revisado.');
    }

    if (dto.decision === 'REJECT') {
      const reason = dto.rejectionReason?.trim() || dto.note?.trim();
      if (!reason) {
        throw new BadRequestException('Indica el motivo del rechazo del comprobante.');
      }
      const rejectedOrder = await this.prisma.$transaction(async (tx) => {
        const { count } = await tx.transferProof.updateMany({
          where: { id: proofId, status: 'PENDING_REVIEW' },
          data: {
            status: 'REJECTED',
            rejectionReason: reason,
            reviewedById: user.id,
            reviewedAt: new Date(),
          },
        });
        if (!count) throw new ConflictException('El comprobante ya fue revisado.');

        await this.bump(tx, order, user, `Comprobante rechazado: ${reason}`);
        await this.notifications.notify(tx, order.customerId, {
          orderId: id,
          category: 'PAYMENT',
          title: `Comprobante rechazado · Pedido #${order.number}`,
          body: `Motivo: ${reason}. Por favor sube un nuevo comprobante.`,
          data: { type: 'TRANSFER_REJECTED', orderId: id, proofId },
        });
        await tx.auditLog.create({
          data: {
            actorId: user.id,
            actorRole: user.role,
            action: 'TRANSFER_PROOF_REJECTED',
            entity: 'TransferProof',
            entityId: proofId,
            reason,
          },
        });
        return this.loadOrder(id, tx);
      });
      this.notifyOrderRealtimeStatus(rejectedOrder);
      return this.get(user, id);
    }

    const note = dto.note?.trim() || 'Transferencia verificada por administración';
    const difference = order.status !== 'PAYMENT_PENDING';
    // Compatibilidad con confirmaciones manuales anteriores que dejaron la evidencia pendiente.
    const paymentAlreadyConfirmed = order.paymentStatus === 'PAID'
      && order.paymentMethodKind === 'TRANSFER' && order.status !== 'CANCELLED';
    if (!paymentAlreadyConfirmed && difference && (order.paymentStatus !== 'PENDING' || ['CANCELLED', 'COMPLETED'].includes(order.status))) {
      throw new ConflictException('El pedido no tiene un pago pendiente por confirmar.');
    }

    const approvedOrder = await this.prisma.$transaction(async (tx) => {
      const { count } = await tx.transferProof.updateMany({
        where: { id: proofId, status: 'PENDING_REVIEW' },
        data: {
          status: 'APPROVED',
          reviewedById: user.id,
          reviewedAt: new Date(),
        },
      });
      if (!count) throw new ConflictException('El comprobante ya fue revisado.');

      await this.wallet.lockCustomer(tx, order.customerId);
      const outstanding = new D(order.total).sub(await this.paidAmount(tx, id));
      if (paymentAlreadyConfirmed) {
        const confirmation = await tx.auditLog.findFirst({
          where: {
            entity: 'Order', entityId: id, action: 'ORDER_PAYMENT_CONFIRMED',
            createdAt: { gte: proof.createdAt },
            after: { path: ['amount'], equals: proof.amount.toString() },
          },
          select: { id: true },
        });
        if (!confirmation || !outstanding.eq(0)) {
          throw new ConflictException('No se puede vincular el comprobante a un pago manual confirmado y saldado.');
        }
      } else if (difference && outstanding.lte(0)) {
        throw new ConflictException('El pedido no tiene saldo pendiente.');
      }
      if (!paymentAlreadyConfirmed && outstanding.gt(0)) {
        await this.wallet.post(tx, {
          customerId: order.customerId,
          orderId: id,
          type: 'CREDIT',
          amount: outstanding,
          reference: `ORDER:${order.number}:TRANSFER_PROOF:${proofId}`,
          description: note,
          idempotencyKey: `order-manual-credit:${id}:v${order.version}`,
        });
        await this.wallet.post(tx, {
          customerId: order.customerId,
          orderId: id,
          type: 'DEBIT',
          amount: outstanding.neg(),
          reference: `ORDER:${order.number}`,
          description: 'Pago del pedido (transferencia verificada)',
          idempotencyKey: `order-payment:${id}:v${order.version}`,
        });
      }
      if (paymentAlreadyConfirmed) await this.bump(tx, order, user, `Comprobante de pago ya confirmado verificado: ${note}`);
      else if (difference) await this.bump(tx, order, user, `Pago de diferencia confirmado: ${note}`);
      else await this.applyTransition(tx, order, 'CONFIRMED', user, note);

      await tx.order.update({
        where: { id },
        data: { paymentStatus: 'PAID', paymentMethodKind: 'TRANSFER' },
      });
      await this.notifications.notify(tx, order.customerId, {
        orderId: id,
        category: 'PAYMENT',
        title: `Transferencia aprobada · Pedido #${order.number}`,
        body: 'Tu pago por transferencia fue verificado correctamente.',
        data: { type: 'TRANSFER_APPROVED', orderId: id, proofId },
      });
      await tx.auditLog.create({
        data: {
          actorId: user.id,
          actorRole: user.role,
          action: 'TRANSFER_PROOF_APPROVED',
          entity: 'TransferProof',
          entityId: proofId,
          reason: note,
          after: { orderId: id, amount: outstanding.toString(), paymentAlreadyConfirmed },
        },
      });
      return this.loadOrder(id, tx);
    });
    this.notifyOrderRealtimeStatus(approvedOrder);
    return this.get(user, id);
  }

  // Cierra el pedido entregado. Requiere que no quede saldo por cobrar.
  async complete(user: AuthUser, id: string, dto: { expectedVersion: number }) {
    const order = await this.loadOrder(id);
    this.assertCanView(user, order);
    if (user.role !== 'ADMIN' && user.role !== 'SUPERVISOR')
      throw new ForbiddenException('Solo el personal cierra pedidos.');
    this.assertVersion(order, dto.expectedVersion);
    if (order.status !== 'DELIVERED')
      throw new ConflictException('Solo se cierra un pedido entregado.');
    const closedOrder = await this.prisma.$transaction(async (tx) => {
      const outstanding = new D(order.total).sub(await this.paidAmount(tx, id));
      if (outstanding.gt(0))
        throw new ConflictException(
          `El pedido tiene saldo pendiente de ${outstanding.toString()}.`,
        );
      await this.applyTransition(tx, order, 'COMPLETED', user, 'Pedido cerrado');
      await this.points.accrueForOrder(tx, order);
      return this.loadOrder(id, tx);
    });
    this.notifyOrderRealtimeStatus(closedOrder);
    return this.view(closedOrder);
  }

  // Carga el pedido validando que el usuario pueda verlo (para módulos colaboradores).
  async forUser(user: AuthUser, id: string) {
    const order = await this.loadOrder(id);
    this.assertCanView(user, order);
    return order;
  }

  async viewFor(user: AuthUser, id: string) {
    return this.view(await this.forUser(user, id));
  }

  // ------------------------------------------------------------------ Internos

  // Para los módulos dueños de una puerta (pago, custodia, pesaje...): mueve el pedido sin pasar
  // por la restricción de puerta, pero sí validando que la transición exista y la versión coincida.
  async applyTransition(
    tx: Tx,
    order: {
      id: string;
      version: number;
      status: OrderStatus;
      mode: FullOrder['mode'];
      pricingModel?: FullOrder['pricingModel'];
    },
    to: OrderStatus,
    actor: AuthUser,
    note?: string,
  ) {
    if (!findTransition(order.status, to, order.mode, order.pricingModel))
      throw new ConflictException(`No se permite pasar de ${order.status} a ${to}.`);
    const startsPickup = ['PICKUP_ASSIGNED', 'HEADING_TO_PICKUP'].includes(to);
    const startsDelivery = ['DELIVERY_ASSIGNED', 'OUT_FOR_DELIVERY'].includes(to)
      || (to === 'DELIVERED' && order.mode === 'HOME_STORE');
    if (startsPickup || startsDelivery) {
      const policy = await tx.businessPolicy.findFirstOrThrow({ where: { active: true } });
      if (policy.requireRescheduleExpiredSlots) {
        const legs = await tx.fulfillmentLeg.findMany({ where: { orderId: order.id }, include: { slot: true } });
        const expired = expiredScheduledLegs(legs, policy.timezone)
          .filter(kind => startsPickup || kind === 'OUTBOUND');
        if (expired.length) {
          throw new UnprocessableEntityException({
            message: 'La franja programada ya terminó. Reprograma el horario antes de asignar o iniciar el servicio. El pago confirmado se conserva.',
            code: 'SCHEDULE_EXPIRED', expiredLegs: expired,
          });
        }
      }
    }
    const { count } = await tx.order.updateMany({
      where: { id: order.id, version: order.version, status: order.status },
      data: { status: to, version: { increment: 1 } },
    });
    if (!count)
      throw new ConflictException('El pedido cambió; recárgalo e intenta de nuevo.');
    // El avance del tramo vive en FulfillmentLeg.
    const kind = to.endsWith('PICKUP') ? 'INBOUND' : 'OUTBOUND';
    if (to === 'HEADING_TO_PICKUP' || to === 'OUT_FOR_DELIVERY')
      await tx.fulfillmentLeg.updateMany({
        where: { orderId: order.id, kind },
        data: { status: 'IN_PROGRESS', startedAt: new Date() },
      });
    if (to === 'ARRIVED_FOR_PICKUP' || to === 'ARRIVED_FOR_DELIVERY')
      await tx.fulfillmentLeg.updateMany({
        where: { orderId: order.id, kind },
        data: { status: 'AWAITING_HANDOFF' },
      });
    // La custodia cierra el tramo: la ropa llega a la sede (recogida) o al cliente (entrega).
    if (to === 'AT_FACILITY' || to === 'DELIVERED')
      await tx.fulfillmentLeg.updateMany({
        where: { orderId: order.id, kind: to === 'AT_FACILITY' ? 'INBOUND' : 'OUTBOUND' },
        data: { status: 'COMPLETED', completedAt: new Date() },
      });
    await tx.orderEvent.create({
      data: {
        orderId: order.id, status: to, title: `Estado: ${to}`,
        description: note, actorId: actor.id, actorRole: actor.role,
      },
    });
    const owner = await tx.order.findUniqueOrThrow({
      where: { id: order.id },
      select: { id: true, customerId: true },
    });
    await this.notifications.orderStatus(tx, owner, to);
  }

  private async bump(tx: Tx, order: FullOrder, actor: AuthUser, title: string) {
    const { count } = await tx.order.updateMany({
      where: { id: order.id, version: order.version },
      data: { version: { increment: 1 } },
    });
    if (!count) throw new ConflictException('El pedido cambió; recárgalo e intenta de nuevo.');
    await tx.orderEvent.create({
      data: { orderId: order.id, status: order.status, title, actorId: actor.id, actorRole: actor.role },
    });
  }

  private async createLeg(
    tx: Tx,
    orderId: string,
    kind: 'INBOUND' | 'OUTBOUND',
    method: 'DRIVER' | 'CUSTOMER',
    addressText: string,
    latitude: Prisma.Decimal | number,
    longitude: Prisma.Decimal | number,
    slot: TimeSlot | null,
  ) {
    const leg = await tx.fulfillmentLeg.create({
      data: {
        orderId, kind, method, addressText,
        latitude, longitude,
        status: slot ? 'SCHEDULED' : 'PENDING',
        scheduledDate: slot?.date ?? null,
        slotId: slot?.id ?? null,
      },
    });
    if (slot) {
      await this.slots.reserveCapacity(tx, slot.id);
      await tx.slotReservation.create({ data: { slotId: slot.id, legId: leg.id } });
    }
  }

  private async usableSlot(
    db: Pick<PrismaService, 'timeSlot'> | Tx,
    slotId: string,
    context: TimeSlot['context'],
    facilityId: string,
    timezone: string,
  ): Promise<TimeSlot> {
    const slot = await db.timeSlot.findUnique({ where: { id: slotId } });
    if (!slot || !slot.active) throw new NotFoundException('La franja no existe o está inactiva.');
    if (slot.context !== context || slot.facilityId !== facilityId)
      throw new BadRequestException('La franja no corresponde a la sede o al tipo de servicio.');
    if (zonedToUtc(ymd(slot.date), slot.endTime, timezone) <= new Date())
      throw new UnprocessableEntityException('La franja ya terminó.');
    if (slot.reservedCount >= slot.capacity)
      throw new ConflictException('La franja ya no tiene cupo disponible.');
    return slot;
  }

  // La entrega no puede empezar antes de que termine la franja de recogida.
  private assertDeliveryAfterPickup(
    pickup: Pick<TimeSlot, 'date' | 'endTime'>,
    delivery: Pick<TimeSlot, 'date' | 'startTime'>,
  ) {
    if (`${ymd(delivery.date)} ${delivery.startTime}` < `${ymd(pickup.date)} ${pickup.endTime}`)
      throw new UnprocessableEntityException(
        'La franja de entrega debe empezar cuando termina la recogida o después.',
      );
  }

  private isPastCutoff(slot: TimeSlot, cutoffMinutes: number, policy: BusinessPolicy) {
    const start = zonedToUtc(ymd(slot.date), slot.startTime, policy.timezone);
    return Date.now() > start.getTime() - cutoffMinutes * 60_000;
  }

  private async ownedAddress(customerId: string, id: string) {
    const a = await this.prisma.address.findFirst({ where: { id, customerId, deletedAt: null } });
    if (!a) throw new NotFoundException('La dirección no existe.');
    return a;
  }

  private assertCoverage(polygon: Prisma.JsonValue, p: { latitude: Prisma.Decimal | number; longitude: Prisma.Decimal | number }) {
    const point: LatLng = { lat: Number(p.latitude), lng: Number(p.longitude) };
    if (!pointInPolygon(point, polygon as unknown as LatLng[]))
      throw new UnprocessableEntityException('La dirección está fuera de la zona de cobertura de la sede.');
  }

  private async priceLines(dto: CreateOrderDto) {
    if (!dto.items?.length) return [];
    const garmentIds = [...new Set(dto.items.map((i) => i.garmentId))];
    const serviceIds = [...new Set(dto.items.map((i) => i.serviceId))];
    const [garments, services] = await Promise.all([
      this.prisma.garmentType.findMany({ where: { id: { in: garmentIds }, active: true } }),
      this.prisma.serviceType.findMany({ where: { id: { in: serviceIds }, active: true } }),
    ]);
    return dto.items.map((it) => {
      const g = garments.find((x) => x.id === it.garmentId);
      const s = services.find((x) => x.id === it.serviceId);
      if (!g || !s)
        throw new UnprocessableEntityException('Una prenda o servicio no existe o está inactivo.');
      return { unitPrice: new D(g.basePrice).add(s.extraPrice), quantity: it.quantity };
    });
  }

  private async activeExtras(ids: string[]) {
    const extras = await this.prisma.extra.findMany({ where: { id: { in: ids }, active: true } });
    if (extras.length !== ids.length)
      throw new UnprocessableEntityException('Un extra no existe o está inactivo.');
    return extras;
  }

  private async activeWeightTier(id: string) {
    const tier = await this.prisma.weightTier.findUnique({ where: { id } });
    if (!tier || !tier.active)
      throw new UnprocessableEntityException('La bolsa elegida no existe o ya no está disponible.');
    return tier;
  }

  private async findPromotion(code: string, customerId: string) {
    const promo = await this.prisma.promotion.findUnique({ where: { code: code.trim().toUpperCase() } });
    if (!promo || !promo.active || (promo.customerId && promo.customerId !== customerId)) {
      throw new NotFoundException('La promoción no existe.');
    }
    return promo;
  }

  private async scopeFilter(user: AuthUser): Promise<Prisma.OrderWhereInput> {
    switch (user.role) {
      case 'ADMIN':
        return {};
      case 'SUPERVISOR':
        return { facilityId: user.facilityId ?? '00000000-0000-0000-0000-000000000000' };
      case 'DRIVER':
        return { legs: { some: { driver: { userId: user.id } } } };
      default:
        return { customer: { userId: user.id } };
    }
  }

  private assertCanView(user: AuthUser, order: FullOrder) {
    const ok =
      user.role === 'ADMIN' ||
      (user.role === 'SUPERVISOR' && user.facilityId === order.facilityId) ||
      (user.role === 'CLIENT' && order.customer.userId === user.id) ||
      (user.role === 'DRIVER' && order.legs.some((l) => l.driver?.userId === user.id));
    if (!ok) throw new NotFoundException('El pedido no existe.');
  }

  // El chofer solo mueve el pedido mientras el tramo vigente esté asignado a él.
  private assertAssignedDriver(user: AuthUser, order: FullOrder) {
    const leg = order.legs.find((l) => l.kind === legKindFor(order.status));
    if (leg?.driver?.userId !== user.id)
      throw new ForbiddenException('El pedido no está asignado a ti.');
  }

  private assertVersion(order: { version: number }, expected: number) {
    if (order.version !== expected)
      throw new ConflictException(
        `El pedido cambió (versión ${order.version}); recárgalo e intenta de nuevo.`,
      );
  }

  private async loadOrder(id: string, db: Pick<PrismaService, 'order'> | Tx = this.prisma) {
    const order = await db.order.findUnique({ where: { id }, include: ORDER_INCLUDE });
    if (!order) throw new NotFoundException('El pedido no existe.');
    return order;
  }

  // ------------------------------------------------------------------ Seguimiento en vivo

  // Vista táctica del pedido: tramo activo, dirección del cliente, sede y chofer con su
  // última ubicación. Aplica la misma visibilidad que el detalle del pedido.
  async tracking(user: AuthUser, id: string) {
    const order = await this.loadOrder(id);
    this.assertCanView(user, order);
    const activeLeg = trackingLegFor(order.status);
    const leg = activeLeg ? order.legs.find((l) => l.kind === activeLeg) : undefined;
    // Sin tramo activo se muestra la dirección de recogida del cliente.
    const addressLeg = leg ?? order.legs.find((l) => l.kind === 'INBOUND')!;

    const facility = await this.prisma.facility.findUniqueOrThrow({
      where: { id: order.facilityId },
      select: { id: true, name: true, address: true, latitude: true, longitude: true },
    });
    const driver = leg?.driverId
      ? await this.prisma.driver.findUnique({
          where: { id: leg.driverId },
          include: { user: { select: { name: true, phone: true } } },
        })
      : null;

    const live = driver ? this.trackingGateway?.getLatestDriverLocation(driver.id) : null;
    const useLive = !!live && isLocationFresh(live.timestamp);
    const driverLat = useLive
      ? live.lat
      : driver?.latitude === null || driver?.latitude === undefined
        ? null
        : Number(driver.latitude);
    const driverLng = useLive
      ? live.lng
      : driver?.longitude === null || driver?.longitude === undefined
        ? null
        : Number(driver.longitude);
    const driverLocationAt = useLive
      ? new Date(live.timestamp).toISOString()
      : driver?.locationAt
        ? driver.locationAt.toISOString()
        : null;

    return {
      orderId: order.id,
      orderNumber: order.number,
      status: order.status,
      mode: order.mode,
      activeLeg,
      isLiveTrackingActive: isLiveCustomerTrackingStatus(order.status),
      customerAddress: {
        text: addressLeg.addressText,
        latitude: Number(addressLeg.latitude),
        longitude: Number(addressLeg.longitude),
      },
      facility: {
        id: facility.id,
        name: facility.name,
        address: facility.address,
        latitude: Number(facility.latitude),
        longitude: Number(facility.longitude),
      },
      assignedDriver: driver
        ? {
            driverId: driver.id,
            name: driver.user.name,
            phone: driver.user.phone,
            plate: driver.plate,
            vehicle: driver.vehicle,
            status: driver.status,
            latitude: driverLat,
            longitude: driverLng,
            heading: useLive ? (live.heading ?? null) : null,
            speed: useLive ? (live.speed ?? null) : null,
            locationAt: driverLocationAt,
          }
        : null,
    };
  }

  async route(user: AuthUser, id: string) {
    const order = await this.loadOrder(id);
    this.assertCanView(user, order);
    if (!this.orderEta) {
      throw new BadRequestException('Servicio de rutas no disponible.');
    }
    this.orderEta.consumeUserBudget(user.id);
    return this.orderEta.getRouteForOrder(id);
  }

  async eta(user: AuthUser, id: string) {
    const order = await this.loadOrder(id);
    this.assertCanView(user, order);
    if (!this.orderEta) {
      throw new BadRequestException('Servicio de ETA no disponible.');
    }
    this.orderEta.consumeUserBudget(user.id);
    return this.orderEta.getEtaForOrder(id);
  }

  async notifyStatusChangedById(orderId: string): Promise<void> {
    const updated = await this.loadOrder(orderId);
    this.notifyOrderRealtimeStatus(updated);
  }

  private notifyOrderRealtimeStatus(order: FullOrder, extraDriverUserIds: string[] = []): void {
    const activeLeg = liveTrackingLegFor(order.status);
    const driverUserIds = [
      ...new Set([
        ...order.legs
          .map((l) => l.driver?.userId)
          .filter((uid): uid is string => typeof uid === 'string'),
        ...extraDriverUserIds,
      ]),
    ];

    this.trackingGateway?.emitOrderStatusChanged({
      orderId: order.id,
      orderNumber: order.number,
      facilityId: order.facilityId,
      status: order.status,
      activeLeg,
      customerUserId: order.customer.userId,
      driverUserIds,
      updatedAt: new Date().toISOString(),
    });
    this.orderEta?.syncTrackingForStatus(order.id, order.status);
    // Iniciar recorrido pone al chofer En servicio; al cerrar el tramo vuelve a Disponible.
    void this.trackingGateway
      ?.reconcileDriverStatusesForUsers(driverUserIds)
      .catch((error: unknown) =>
        new Logger('OrderRealtime').error(
          'No se pudo reconciliar el estado de los choferes: ' + (error instanceof Error ? error.message : 'error desconocido'),
        ),
      );
  }

  private view(order: FullOrder) {
    return {
      ...order,
      facilityName: order.facility?.name,
      customerName: order.customer?.user?.name,
      customerEmail: order.customer?.user?.email,
      customerPhone: order.customer?.user?.phone,
    };
  }
}
