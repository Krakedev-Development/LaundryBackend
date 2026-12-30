import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import type { AuthUser } from '../common/decorators/auth.decorators';
import { Prisma, type IncidentStatus, type OrderStatus } from '../generated/prisma/client';
import { detectImageMime } from '../kyc/image-type';
import { NotificationsService } from '../notifications/notifications.service';
import { OrdersService } from '../orders/orders.service';
import { PrismaService } from '../prisma/prisma.service';
import { WalletService } from '../wallet/wallet.service';
import type {
  ApplyIncidentAdjustmentDto,
  CreateIncidentDto,
  SetIncidentStatusDto,
} from './dto/incidents.dto';
import { computeIncidentReduction } from './incident-adjustment.util';

type Tx = Prisma.TransactionClient;
// Tope de filas por consulta mientras los listados no tengan paginación.
const LIST_LIMIT = 200;
export const MAX_INCIDENT_PHOTO_BYTES = 6 * 1024 * 1024;
const MAX_PHOTOS_PER_INCIDENT = 10;
const isStaff = (u: AuthUser) => u.role === 'ADMIN' || u.role === 'SUPERVISOR';

const INCIDENT_INCLUDE = {
  photos: {
    select: { id: true, mimeType: true, sizeBytes: true, createdAt: true },
    orderBy: { createdAt: 'asc' },
  },
  adjustments: {
    select: {
      id: true,
      type: true,
      customerMessage: true,
      amountDifference: true,
      status: true,
      createdAt: true,
    },
    orderBy: { createdAt: 'asc' },
  },
} satisfies Prisma.IncidentInclude;

// Estados en los que una incidencia puede retener el pedido (pausar su flujo).
const NOT_HOLDABLE: readonly OrderStatus[] = [
  'PAYMENT_PENDING',
  'DELIVERED',
  'COMPLETED',
  'CANCELLED',
  'INCIDENT',
];

const NEXT: Record<IncidentStatus, IncidentStatus[]> = {
  OPEN: ['IN_REVIEW', 'RESOLVED'],
  IN_REVIEW: ['RESOLVED'],
  RESOLVED: ['CLOSED'],
  CLOSED: [],
};

@Injectable()
export class IncidentsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly orders: OrdersService,
    private readonly notifications: NotificationsService,
    private readonly wallet: WalletService,
  ) {}

  // Cualquier participante del pedido reporta; solo chofer y personal pueden retenerlo.
  async create(user: AuthUser, dto: CreateIncidentDto) {
    const order = await this.orders.forUser(user, dto.orderId);
    if (dto.holdOrder && user.role === 'CLIENT')
      throw new ForbiddenException('Solo el chofer o el personal pueden retener un pedido.');
    if (dto.holdOrder && NOT_HOLDABLE.includes(order.status))
      throw new ConflictException(`Un pedido en ${order.status} no puede retenerse.`);

    const driver =
      user.role === 'DRIVER'
        ? await this.prisma.driver.findUnique({ where: { userId: user.id } })
        : null;

    const created = await this.prisma.$transaction(async (tx) => {
      const incident = await tx.incident.create({
        data: {
          orderId: order.id,
          driverId: driver?.id,
          type: dto.type.trim(),
          severity: dto.severity,
          description: dto.description.trim(),
          evidenceRefs: dto.evidenceRefs ?? [],
          previousStatus: dto.holdOrder ? order.status : null,
          createdById: user.id,
        },
        include: INCIDENT_INCLUDE,
      });
      if (dto.holdOrder) {
        const { count } = await tx.order.updateMany({
          where: { id: order.id, status: order.status },
          data: { status: 'INCIDENT', version: { increment: 1 } },
        });
        if (!count) throw new ConflictException('El pedido cambió; intenta de nuevo.');
        await tx.orderEvent.create({
          data: {
            orderId: order.id,
            status: 'INCIDENT',
            title: 'Pedido retenido por incidencia',
            description: dto.type.trim(),
            actorId: user.id,
            actorRole: user.role,
          },
        });
        await this.notifications.notify(tx, order.customerId, {
          orderId: order.id,
          category: 'INCIDENT',
          title: 'Incidencia en tu pedido',
          body: 'Detectamos un inconveniente y lo estamos revisando.',
        });
      }
      return incident;
    });
    // Retener detiene el seguimiento en vivo: se avisa a la app del cliente y del chofer.
    if (dto.holdOrder) await this.orders.notifyStatusChangedById(order.id);
    return created;
  }

  async list(user: AuthUser, q: { status?: string; orderId?: string }) {
    const statuses: IncidentStatus[] = ['OPEN', 'IN_REVIEW', 'RESOLVED', 'CLOSED'];
    if (q.status && !statuses.includes(q.status as IncidentStatus))
      throw new BadRequestException('Estado desconocido.');
    if (q.orderId) {
      await this.orders.forUser(user, q.orderId);
    }
    const where: Prisma.IncidentWhereInput = {
      ...(q.status ? { status: q.status as IncidentStatus } : {}),
      ...(q.orderId ? { orderId: q.orderId } : {}),
    };
    if (user.role === 'SUPERVISOR') {
      where.order = { facilityId: user.facilityId ?? '00000000-0000-0000-0000-000000000000' };
    } else if (user.role === 'CLIENT') {
      where.order = { customer: { userId: user.id } };
      where.createdById = user.id;
    } else if (!isStaff(user) && !q.orderId) {
      where.createdById = user.id;
    }
    return this.prisma.incident.findMany({
      where,
      include: INCIDENT_INCLUDE,
      orderBy: [{ createdAt: 'desc' }],
      take: LIST_LIMIT,
    });
  }

  async setStatus(user: AuthUser, id: string, dto: SetIncidentStatusDto) {
    const incident = await this.prisma.incident.findUnique({
      where: { id },
      include: { order: true },
    });
    if (
      !incident ||
      (user.role === 'SUPERVISOR' && incident.order.facilityId !== user.facilityId)
    )
      throw new NotFoundException('La incidencia no existe.');
    if (!NEXT[incident.status].includes(dto.status))
      throw new ConflictException(
        `No se puede pasar de ${incident.status} a ${dto.status}.`,
      );
    if (dto.status === 'RESOLVED' && !dto.resolution?.trim())
      throw new BadRequestException('Describe la resolución.');

    const updated = await this.prisma.$transaction(async (tx) => {
      const { count } = await tx.incident.updateMany({
        where: { id, status: incident.status },
        data: {
          status: dto.status,
          resolution: dto.resolution?.trim() ?? undefined,
          resolvedAt: dto.status === 'RESOLVED' ? new Date() : undefined,
        },
      });
      if (!count) throw new ConflictException('La incidencia cambió; intenta de nuevo.');
      if (dto.status === 'RESOLVED' && incident.previousStatus)
        await this.releaseOrder(tx, incident.order, incident.previousStatus, user);
      return tx.incident.findUniqueOrThrow({ where: { id }, include: INCIDENT_INCLUDE });
    });
    // Al liberar, el pedido vuelve a su estado previo: si era un tramo hacia el cliente se
    // reanuda el seguimiento en vivo y el envío del tiempo estimado.
    if (dto.status === 'RESOLVED' && incident.previousStatus)
      await this.orders.notifyStatusChangedById(incident.orderId);
    return updated;
  }

  async uploadPhoto(user: AuthUser, incidentId: string, file?: { buffer: Buffer }) {
    if (!file?.buffer?.length) {
      throw new BadRequestException('Adjunta la imagen de la incidencia.');
    }
    if (file.buffer.length > MAX_INCIDENT_PHOTO_BYTES) {
      throw new BadRequestException('La imagen supera el tamaño máximo de 6 MB.');
    }
    const mimeType = detectImageMime(file.buffer);
    if (!mimeType) {
      throw new BadRequestException('Formato de imagen no válido. Usa JPEG, PNG o WebP.');
    }

    const incident = await this.prisma.incident.findUnique({
      where: { id: incidentId },
      select: { id: true, orderId: true, createdById: true },
    });
    if (!incident) throw new NotFoundException('La incidencia no existe.');
    await this.orders.forUser(user, incident.orderId);
    this.assertClientOwnsIncident(user, incident.createdById, 'La incidencia no existe.');

    const existingCount = await this.prisma.incidentPhoto.count({
      where: { incidentId },
    });
    if (existingCount >= MAX_PHOTOS_PER_INCIDENT) {
      throw new ConflictException(
        `La incidencia ya alcanzó el límite de ${MAX_PHOTOS_PER_INCIDENT} fotos.`,
      );
    }

    return this.prisma.incidentPhoto.create({
      data: {
        incidentId,
        data: new Uint8Array(file.buffer),
        mimeType,
        sizeBytes: file.buffer.length,
        uploadedById: user.id,
      },
      select: {
        id: true,
        incidentId: true,
        mimeType: true,
        sizeBytes: true,
        createdAt: true,
      },
    });
  }

  async getPhoto(user: AuthUser, incidentId: string, photoId: string) {
    const photo = await this.prisma.incidentPhoto.findFirst({
      where: { id: photoId, incidentId },
      select: {
        data: true,
        mimeType: true,
        incident: { select: { orderId: true, createdById: true } },
      },
    });
    if (!photo) throw new NotFoundException('La foto no existe.');
    await this.orders.forUser(user, photo.incident.orderId);
    this.assertClientOwnsIncident(user, photo.incident.createdById, 'La foto no existe.');
    return { data: Buffer.from(photo.data), mimeType: photo.mimeType };
  }

  async applyAdjustment(
    user: AuthUser,
    incidentId: string,
    dto: ApplyIncidentAdjustmentDto,
  ) {
    if (!isStaff(user)) {
      throw new ForbiddenException('Solo el personal puede ajustar pedidos por incidencia.');
    }
    const incident = await this.prisma.incident.findUnique({
      where: { id: incidentId },
      include: {
        order: {
          include: {
            items: true,
            extras: true,
          },
        },
      },
    });
    if (
      !incident ||
      (user.role === 'SUPERVISOR' && incident.order.facilityId !== user.facilityId)
    ) {
      throw new NotFoundException('La incidencia no existe.');
    }
    const { order } = incident;
    if (['CANCELLED', 'COMPLETED'].includes(order.status)) {
      throw new ConflictException(`No se puede modificar un pedido en ${order.status}.`);
    }
    if (order.version !== dto.expectedVersion) {
      throw new ConflictException(
        `El pedido cambió (versión ${order.version}); recárgalo e intenta de nuevo.`,
      );
    }

    const calc = computeIncidentReduction({
      orderTotal: order.total,
      itemsSubtotal: order.itemsSubtotal,
      extrasTotal: order.extrasTotal,
      discount: order.discount,
      items: order.items,
      extras: order.extras,
      itemChanges: dto.itemChanges,
      removeExtraIds: dto.removeExtraIds,
      discountAmount: dto.discountAmount,
    });

    const result = await this.prisma.$transaction(async (tx) => {
      for (const itemUpdate of calc.itemUpdates) {
        if (itemUpdate.deleteRow) {
          await tx.orderItem.delete({ where: { id: itemUpdate.id } });
        } else {
          await tx.orderItem.update({
            where: { id: itemUpdate.id },
            data: { quantity: itemUpdate.newQuantity },
          });
        }
      }
      if (calc.removedExtraIds.length > 0) {
        await tx.orderExtra.deleteMany({
          where: { id: { in: calc.removedExtraIds }, orderId: order.id },
        });
      }

      const adjustment = await tx.priceAdjustment.create({
        data: {
          orderId: order.id,
          incidentId: incident.id,
          type: 'INCIDENT_DISCOUNT',
          internalReason: dto.internalReason.trim(),
          customerMessage: dto.customerMessage.trim(),
          amountDifference: calc.effectiveReduction.neg(),
          requiresCustomerApproval: false,
          status: 'APPROVED',
          resolvedAt: new Date(),
          createdById: user.id,
        },
      });

      const { count } = await tx.order.updateMany({
        where: { id: order.id, version: order.version },
        data: {
          total: calc.newTotal,
          itemsSubtotal: calc.newItemsSubtotal,
          extrasTotal: calc.newExtrasTotal,
          discount: calc.newDiscount,
          version: { increment: 1 },
        },
      });
      if (!count) {
        throw new ConflictException('El pedido cambió; recárgalo e intenta de nuevo.');
      }

      await this.wallet.lockCustomer(tx, order.customerId);
      const paid = await this.orders.paidAmount(tx, order.id);
      let refundAmount = new Prisma.Decimal(0);
      if (paid.gt(calc.newTotal)) {
        refundAmount = paid.sub(calc.newTotal);
        await this.wallet.post(tx, {
          customerId: order.customerId,
          orderId: order.id,
          type: 'REFUND',
          amount: refundAmount,
          reference: `ORDER:${order.number}:INCIDENT_REFUND`,
          description: `Reembolso por incidencia: ${dto.customerMessage.trim()}`,
          idempotencyKey: `incident-refund:${incident.id}:${adjustment.id}`,
        });
      } else if (paid.gte(calc.newTotal) && order.paymentStatus === 'PENDING') {
        await tx.order.update({
          where: { id: order.id },
          data: { paymentStatus: 'PAID' },
        });
      }

      await tx.orderEvent.create({
        data: {
          orderId: order.id,
          status: order.status,
          title: 'Pedido modificado por incidencia',
          description: `${dto.customerMessage.trim()} (-$${calc.effectiveReduction.toFixed(2)})`,
          actorId: user.id,
          actorRole: user.role,
        },
      });

      await this.notifications.notify(tx, order.customerId, {
        orderId: order.id,
        category: 'INCIDENT',
        title: `Ajuste aplicado a tu pedido #${order.number}`,
        body: refundAmount.gt(0)
          ? `${dto.customerMessage.trim()}. Se descontó $${calc.effectiveReduction.toFixed(2)} y se acreditó $${refundAmount.toFixed(2)} a tu billetera.`
          : `${dto.customerMessage.trim()}. Nuevo total: $${calc.newTotal.toFixed(2)}.`,
        data: { type: 'INCIDENT_ADJUSTMENT', orderId: order.id, incidentId: incident.id },
      });

      await tx.auditLog.create({
        data: {
          actorId: user.id,
          actorRole: user.role,
          action: 'INCIDENT_ORDER_ADJUSTED',
          entity: 'Incident',
          entityId: incident.id,
          reason: dto.internalReason.trim(),
          after: {
            orderId: order.id,
            reduction: calc.effectiveReduction.toString(),
            newTotal: calc.newTotal.toString(),
            refundAmount: refundAmount.toString(),
          },
        },
      });

      const updatedIncident = await tx.incident.findUniqueOrThrow({
        where: { id: incident.id },
        include: INCIDENT_INCLUDE,
      });

      return {
        incident: updatedIncident,
        adjustment,
        refundAmount: refundAmount.toFixed(2),
      };
    });

    await this.orders.notifyStatusChangedById(order.id);
    return {
      ...result,
      order: await this.orders.viewFor(user, order.id),
    };
  }

  // El cliente solo opera las incidencias que él reportó; para el resto no se revela su existencia.
  private assertClientOwnsIncident(user: AuthUser, createdById: string | null, message: string) {
    if (user.role === 'CLIENT' && createdById !== user.id) throw new NotFoundException(message);
  }

  // Devuelve el pedido al estado en que estaba cuando se retuvo.
  private async releaseOrder(
    tx: Tx,
    order: { id: string; customerId: string },
    previous: OrderStatus,
    user: AuthUser,
  ) {
    const { count } = await tx.order.updateMany({
      where: { id: order.id, status: 'INCIDENT' },
      data: { status: previous, version: { increment: 1 } },
    });
    if (!count) return;
    await tx.orderEvent.create({
      data: {
        orderId: order.id,
        status: previous,
        title: 'Incidencia resuelta: el pedido continúa',
        actorId: user.id,
        actorRole: user.role,
      },
    });
    await this.notifications.notify(tx, order.customerId, {
      orderId: order.id,
      category: 'INCIDENT',
      title: 'Incidencia resuelta',
      body: 'Resolvimos el inconveniente y tu pedido continúa.',
    });
  }
}
