import type { AuthUser } from '../common/decorators/auth.decorators';
import type { Prisma } from '../generated/prisma/client';

/**
 * Clientes que el personal puede ver: directorio, puntos y canjes. El cliente no
 * tiene sede propia: es de la sede donde tiene al menos un pedido. El administrador ve todos; un
 * supervisor sin sede asignada no ve ninguno.
 */
export function staffCustomerWhere(user: AuthUser): Prisma.CustomerWhereInput {
  if (user.role !== 'SUPERVISOR') return {};
  if (!user.facilityId) return { id: { in: [] } };
  return { orders: { some: { facilityId: user.facilityId } } };
}
