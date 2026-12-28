import { Injectable, NotFoundException } from '@nestjs/common';
import type { Prisma } from '../generated/prisma/client';
import { PrismaService } from '../prisma/prisma.service';

type Tx = Prisma.TransactionClient;

export const TRANSFER_PROOF_SELECT = {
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

export const ORDER_INCLUDE = {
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

@Injectable()
export class OrderLoader {
  constructor(private readonly prisma: PrismaService) {}

  async load(id: string, db: Pick<PrismaService, 'order'> | Tx = this.prisma) {
    const order = await db.order.findUnique({ where: { id }, include: ORDER_INCLUDE });
    if (!order) throw new NotFoundException('El pedido no existe.');
    return order;
  }
}
