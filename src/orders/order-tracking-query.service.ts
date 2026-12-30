import { BadRequestException, Injectable, Optional } from '@nestjs/common';
import type { AuthUser } from '../common/decorators/auth.decorators';
import { PrismaService } from '../prisma/prisma.service';
import { trackingLegFor } from './tracking';
import {
  isLiveCustomerTrackingStatus,
  isLocationFresh,
} from '../tracking/tracking.constants';
import { TrackingGateway } from '../tracking/tracking.gateway';
import { OrderEtaService } from '../tracking/order-eta.service';
import { OrderLoader } from './order-loader';
import { assertCanView } from './order-access';

@Injectable()
export class OrderTrackingQueryService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly loader: OrderLoader,
    @Optional() private readonly trackingGateway?: TrackingGateway,
    @Optional() private readonly orderEta?: OrderEtaService,
  ) {}

  // Vista táctica del pedido: tramo activo, dirección del cliente, sede y chofer con su
  // última ubicación. Aplica la misma visibilidad que el detalle del pedido.
  async tracking(user: AuthUser, id: string) {
    const order = await this.loader.load(id);
    assertCanView(user, order);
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
    const order = await this.loader.load(id);
    assertCanView(user, order);
    if (!this.orderEta) {
      throw new BadRequestException('Servicio de rutas no disponible.');
    }
    this.orderEta.consumeUserBudget(user.id);
    return this.orderEta.getRouteForOrder(id);
  }

  async eta(user: AuthUser, id: string) {
    const order = await this.loader.load(id);
    assertCanView(user, order);
    if (!this.orderEta) {
      throw new BadRequestException('Servicio de ETA no disponible.');
    }
    this.orderEta.consumeUserBudget(user.id);
    return this.orderEta.getEtaForOrder(id);
  }
}
