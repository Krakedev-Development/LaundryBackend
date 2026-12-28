import { Injectable, Logger, Optional } from '@nestjs/common';
import { liveTrackingLegFor } from '../tracking/tracking.constants';
import { TrackingGateway } from '../tracking/tracking.gateway';
import { OrderEtaService } from '../tracking/order-eta.service';
import type { FullOrder } from './order-loader';

@Injectable()
export class OrderRealtimeNotifier {
  constructor(
    @Optional() private readonly trackingGateway?: TrackingGateway,
    @Optional() private readonly orderEta?: OrderEtaService,
  ) {}

  notifyOrderRealtimeStatus(order: FullOrder, extraDriverUserIds: string[] = []): void {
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
}
