import { NotFoundException } from '@nestjs/common';
import type { AuthUser } from '../common/decorators/auth.decorators';
import type { FullOrder } from './order-loader';

export function assertCanView(user: AuthUser, order: FullOrder) {
  const ok =
    user.role === 'ADMIN' ||
    (user.role === 'SUPERVISOR' && user.facilityId === order.facilityId) ||
    (user.role === 'CLIENT' && order.customer.userId === user.id) ||
    (user.role === 'DRIVER' && order.legs.some((l) => l.driver?.userId === user.id));
  if (!ok) throw new NotFoundException('El pedido no existe.');
}
