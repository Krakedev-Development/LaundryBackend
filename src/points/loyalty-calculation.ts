import { Prisma } from '../generated/prisma/client';

// La base monetaria procede de la versión de política del pedido.
export function loyaltyPoints(total: Prisma.Decimal, points: Prisma.Decimal, amount: Prisma.Decimal): number {
  if (amount.lte(0)) throw new Error('El importe para acumular puntos debe ser positivo.');
  return total.mul(points).div(amount).floor().toNumber();
}
