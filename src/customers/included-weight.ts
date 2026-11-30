import { Prisma } from '../generated/prisma/client';
import { isMembershipActive } from './membership.util';

const D = Prisma.Decimal;
type Dec = Prisma.Decimal;

export const LB_PER_KG = new D('2.20462262');

type Db = Pick<Prisma.TransactionClient, 'customer' | 'order'>;

/** Peso incluido del plan expresado en libras (la unidad del cobro por peso). */
export function planIncludedLb(plan: {
  includedWeight: Prisma.Decimal | number | string | null;
  weightUnit: string;
}): Dec {
  if (plan.includedWeight == null) return new D(0);
  const weight = new D(plan.includedWeight);
  if (weight.lte(0)) return new D(0);
  const lb = plan.weightUnit === 'LB' ? weight : weight.mul(LB_PER_KG);
  // Hacia abajo: nunca se cubre más de lo que el plan ofrece.
  return lb.toDecimalPlaces(2, D.ROUND_DOWN);
}

/** Libras del pedido que cubre la bolsa: lo que haya disponible, sin pasar del peso. */
export function coverWeight(weightLb: Dec, availableLb: Dec): Dec {
  if (weightLb.lte(0) || availableLb.lte(0)) return new D(0);
  return Prisma.Decimal.min(weightLb, availableLb).toDecimalPlaces(2, D.ROUND_DOWN);
}

/**
 * Libras que le quedan al cliente en el periodo actual de su membresía. El periodo empieza al
 * suscribirse o renovar (`membershipStartedAt`) y termina al vencer; los pedidos cancelados
 * devuelven sus libras. `excludeOrderId` deja fuera lo reservado por ese pedido.
 */
export async function remainingIncludedLb(
  db: Db,
  customerId: string,
  now = new Date(),
  excludeOrderId?: string,
): Promise<Dec> {
  const customer = await db.customer.findUnique({
    where: { id: customerId },
    select: {
      membershipPlanId: true,
      membershipStatus: true,
      membershipStartedAt: true,
      membershipExpiresAt: true,
      membershipPlan: { select: { active: true, includedWeight: true, weightUnit: true } },
    },
  });
  if (!customer?.membershipPlan?.active || !isMembershipActive(customer, now)) return new D(0);
  const total = planIncludedLb(customer.membershipPlan);
  if (total.lte(0)) return new D(0);

  const used = await db.order.aggregate({
    where: {
      customerId,
      status: { not: 'CANCELLED' },
      includedWeightLb: { not: null },
      ...(customer.membershipStartedAt ? { createdAt: { gte: customer.membershipStartedAt } } : {}),
      ...(excludeOrderId ? { id: { not: excludeOrderId } } : {}),
    },
    _sum: { includedWeightLb: true },
  });
  const rest = total.sub(used._sum.includedWeightLb ?? 0);
  return rest.gt(0) ? rest : new D(0);
}
